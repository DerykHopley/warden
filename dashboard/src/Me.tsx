// The Me page (People spec #561, stories 5 to 8): the person's own first day in their Team. What Warden collects about
// them, at the Team's Privacy tier; the link step, which ties their laptop user name to their pseudonym; and where to go
// next. An Admin's first day is Warden's conversation instead (#945), which asks what they want to do and walks them through
// that module's steps; its places are saved by first-day-saves.ts. They hide the section, and bring it back. Beside or under
// it, an Admin's started modules (Your modules), shown or hidden alike. Then Your sessions: their own Agent sessions,
// each Finding on them opening the detail card. It never names another person. Each read and write is sent only once
// /api/me confirms the Team the page was opened in, with the token that answer was asked with (#603).
import {
  MY_SESSIONS_LIMIT,
  type Finding,
  type FirstDayBody,
  type FirstDayPlace,
  type MeSession,
  type PseudonymLinkBody,
  type SessionOutcome,
} from "@warden/contracts";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { NOT_ANSWERING, sentence, type GetToken, type Refused, type TeamRefusal } from "./api.ts";
import { NOT_ENDED, NOT_JUDGED, timeOrNone } from "./agent-session.ts";
import type { PageProps } from "./App.tsx";
import { sayRefused } from "./change-refused.ts";
import { dayAndTimeWords, dayWords } from "./date-words.ts";
import { FINDING_GONE } from "./decisions.ts";
import { fetchTeamDevices } from "./devices.ts";
import { usePanelFindingFocus } from "./finding-focus.ts";
import { NOTHING_STARTED, readTeamStart, type TeamStart } from "./first-day.ts";
import { createPlaceSaver, type PlaceSaver } from "./first-day-saves.ts";
import { FirstDayConversation } from "./FirstDayConversation.tsx";
import { GuardLocalCommands } from "./GuardLocalCommands.tsx";
import { shortId } from "./findings.ts";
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
  type MySessionsResult,
} from "./me.ts";
import { TIER_WORDS } from "./privacy-tier.ts";
import { askInTeam, writeInTeam } from "./products.ts";
import { SeverityPill } from "./SeverityPill.tsx";
import { CallRefused, TeamRefused, useWardenCall } from "./warden-call.tsx";
import { yourModules, type OwnLaptop } from "./your-modules.ts";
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

/** A first-day place the server didn't take: the conversation goes on, but a reload starts from the last place it took. */
const PLACE_NOT_SAVED = "Warden couldn't save your place, so a reload may start further back.";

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
  const { dismissed, privacyTier, place } = day;
  return {
    kind: "page",
    firstDay: { dismissed, privacyTier, place },
    link: link.link,
    hasLaptopProfile: profile.hasLaptopProfile,
  };
}

/** What takes focus once the next render lands: Show your first day again, the section's heading, or the Connect step's. */
type FocusTarget = "show" | "heading" | "connect";

/** The Admin's own laptop as the Team's reads say it, for Guard's laptop step (#1214); the profile is the page's read. */
type LaptopRead = Omit<OwnLaptop, "hasLaptopProfile">;

/** A refused, unanswered or not yet answered read of the Admin's own laptop: no Device, and no profile in the Team. */
const NO_LAPTOP_READ: LaptopRead = { hasDevice: false, teamHasProfiles: false };

/** The read of the Team's start for the conversation and Your modules, or `off` for anyone but an Admin. */
type StartRead = { kind: "start"; start: TeamStart } | { kind: "off" } | Refused;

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
 * What an Admin's Team has started, for the conversation and Your modules (#945), read only while `reading`; null
 * until the first read answers, so no answer is taken against a start not yet read. While a new read is under way, the
 * last start read for the same Team stays, so Your modules doesn't drop its Done. A refused read counts as nothing
 * started: every step still shows, as a link.
 */
function useTeamStart(
  getToken: GetToken,
  team: string | null,
  reading: boolean,
  onSessionEnded: () => void,
): TeamStart | null {
  const ask = useCallback(
    (): Promise<StartRead> =>
      reading
        ? askInTeam(getToken, team, async (inTeam) => {
            const start = await readTeamStart(inTeam);
            return "kind" in start ? start : { kind: "start" as const, start };
          })
        : Promise.resolve({ kind: "off" }),
    [reading, getToken, team],
  );
  const { result } = useWardenCall(ask, onSessionEnded);
  const answered = result !== "loading" && result.kind === "start" ? result.start : null;
  const [last, setLast] = useState<{ team: string | null; start: TeamStart } | null>(null);
  if (answered !== null && (last?.team !== team || last.start !== answered)) {
    setLast({ team, start: answered });
  }
  if (answered !== null) return answered;
  if (last?.team === team) return last.start;
  return result === "loading" ? null : NOTHING_STARTED;
}

/**
 * The Admin's own laptop, for Guard's laptop step (#1214), read only while `reading`, apart from the Team's start, so
 * the conversation and Your modules never wait on it: until it answers, and when it's refused or not answering, it's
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

/** The Connect step's heading, for an address at `#connect-laptop`; nothing for any other anchor (#1214). */
const findConnectHeading = (anchor: string) =>
  anchor === CONNECT_LAPTOP_ANCHOR ? document.getElementById(CONNECT_LAPTOP_ANCHOR) : null;

/** How long Take me there waits for a place still saving before it leaves anyway: a slow server never traps the Admin. */
const LEAVE_WAIT_MS = 2000;

export function MePage({ getToken, me, onSessionEnded, refreshMe, panel }: PageProps) {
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
  const [line, setLine] = useState<string | null>(null);
  // A first-day place the server didn't take, said under the conversation's answers.
  const [placeLine, setPlaceLine] = useState<string | null>(null);
  // A new Team drops the lines at once: one Team's refusal never shows under another's Hide this.
  const [lineTeam, setLineTeam] = useState(me.team);
  if (lineTeam !== me.team) {
    setLineTeam(me.team);
    setLine(null);
    setPlaceLine(null);
  }
  // The conversation's places, saved one after another for the Team the page shows, only the newest waiting sent. The
  // saver is made as the conversation shows, so it confirms the Team then, and a save sends its request at once (#990).
  // A ref keyed on getToken and the Team, not useMemo: useMemo would make it, and send the Team check, during render
  // for every Me visitor, the conversation shown or not.
  const placeSaver = useRef<{ getToken: GetToken; team: string | null; saver: PlaceSaver } | null>(
    null,
  );
  const ensurePlaceSaver = useCallback((): PlaceSaver => {
    const kept = placeSaver.current;
    if (kept !== null && kept.getToken === getToken && kept.team === me.team) return kept.saver;
    const saver = createPlaceSaver(getToken, me.team);
    placeSaver.current = { getToken, team: me.team, saver };
    return saver;
  }, [getToken, me.team]);
  const focusNext = useRef<FocusTarget | null>(null);
  const showRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const connectRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const target = focusNext.current;
    focusNext.current = null;
    if (target === "show") showRef.current?.focus();
    if (target === "heading") headingRef.current?.focus();
    if (target === "connect") connectRef.current?.focus();
  });

  async function save(dismissed: boolean) {
    const team = me.team;
    if (saving.current.has(team)) return;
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
    // The conversation's place is kept from the page, not the answer: a newer place may still be sending.
    setResult((old) =>
      old !== "loading" && old.kind === "page"
        ? { ...old, firstDay: { ...old.firstDay, dismissed: result.dismissed, privacyTier } }
        : old,
    );
    focusNext.current = result.dismissed ? "show" : "heading";
    // The shell reads the first day again: an Admin's header shows fewer pages while it shows (#945), and `/` lands on Me
    // while it shows, for any Role (#1337).
    refreshMe();
  }

  // Each new place in the conversation: kept on the page at once, so Show your first day again opens the conversation where it was,
  // and saved, so a reload or Take me there comes back to it (#945).
  function savePlace(place: FirstDayPlace) {
    const team = me.team;
    setResult((old) =>
      old !== "loading" && old.kind === "page"
        ? { ...old, firstDay: { ...old.firstDay, place: place } }
        : old,
    );
    void ensurePlaceSaver()
      .save(place)
      .then((result) => {
        // A newer place went in its stead, and says how that went.
        if (result === null || !stillIn(team)) return;
        setPlaceLine(
          result.kind === "saved"
            ? null
            : sayRefused(result, { onSessionEnded, refreshMe }, PLACE_NOT_SAVED),
        );
      });
  }

  // Take me there leaves once the places still saving are saved, or after a short wait, so the page it opens and a
  // return to Me find the conversation where the Admin left it.
  const leave = () =>
    Promise.race([
      ensurePlaceSaver().flush(),
      new Promise<void>((resolve) => setTimeout(resolve, LEAVE_WAIT_MS)),
    ]);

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
    const answer = await askInTeam(getToken, team, readPage);
    if (!stillIn(team)) return null;
    if (answer.kind !== "page")
      return sayRefused(answer, { onSessionEnded, refreshMe }, STEPS_NOT_READ);
    setResult(() => answer);
    if (!answer.hasLaptopProfile) return PROFILE_CHANGED;
    focusNext.current = "connect";
    return null;
  }, [getToken, me.team, stillIn, onSessionEnded, refreshMe, setResult]);

  const shown = page.result !== "loading" && page.result.kind === "page" ? page.result : null;
  const admin = me.role === "admin" && shown !== null;
  const adminFirstDay = admin && !shown.firstDay.dismissed;
  // Read for an Admin whether or not their first day shows: Your modules stays once it's hidden.
  const start = useTeamStart(getToken, me.team, admin, onSessionEnded);
  // Read apart from the start: Guard's laptop step fills in once it answers, and nothing else waits on it (#1214).
  const ownLaptop = useOwnLaptop(
    getToken,
    me.team,
    admin ? { userId: me.userId, hasLaptopProfile: shown.hasLaptopProfile } : null,
    onSessionEnded,
  );
  // The conversation opens once the Team's start is read: its answers pick the first step not done from it.
  const conversation = adminFirstDay && start !== null ? { firstDay: shown.firstDay, start } : null;
  const modules =
    admin && start !== null
      ? yourModules(start, shown.firstDay.place, conversation !== null, {
          hasLaptopProfile: shown.hasLaptopProfile,
          hasDevice: ownLaptop.hasDevice,
          teamHasProfiles: ownLaptop.teamHasProfiles,
        })
      : [];
  // An Admin's Connect step, under Your sessions (#1214): with a Laptop profile, always, so Guard's step's link lands
  // on it and a second laptop can be connected. The typed-link part keeps #945's rule: with the conversation hidden
  // and no verified link, and with no profile or a typed link. `adminConnect` is the Team its commands name, or null.
  const adminConnect = admin && shown.hasLaptopProfile ? me.team : null;
  const adminLinkStep =
    admin &&
    shown.firstDay.dismissed &&
    (shown.link === null || !shown.link.verified) &&
    (shown.link !== null || !shown.hasLaptopProfile);
  // Opened at `#connect-laptop`, the Connect step's heading comes into view once everything above it has shown: the
  // page's read, an Admin's start (the conversation and Your modules), and Your sessions. Not the laptop read: it
  // changes only the words of a step that's already there.
  const [sessionsAnswered, setSessionsAnswered] = useState(false);
  const onSessionsAnswered = useCallback(() => setSessionsAnswered(true), []);
  useLandOnAnchor(
    shown !== null && (me.role !== "admin" || start !== null) && sessionsAnswered,
    findConnectHeading,
  );

  // The conversation is a chat of its own, so the shell's Ask Warden panel waits while it shows (#945). A layout
  // effect, so the panel goes in the commit that shows the conversation: the start is read after an await, and a plain
  // effect would run a task later, showing both between (#1010).
  const conversationShown = conversation !== null;
  useLayoutEffect(() => {
    panel.setOwnChat?.(conversationShown);
    return () => panel.setOwnChat?.(false);
  }, [panel, conversationShown]);
  useEffect(() => {
    if (conversationShown) ensurePlaceSaver();
  }, [conversationShown, ensurePlaceSaver]);

  return (
    <>
      <h1>Me</h1>
      {(page.result === "loading" || (adminFirstDay && start === null)) && (
        <p className="muted">Loading your page…</p>
      )}
      {page.result !== "loading" && <CallRefused result={page.result} onRetry={page.retry} />}
      {page.result !== "loading" && <TeamRefused result={page.result} />}
      {conversation !== null && (
        // The conversation and Your modules share Me's full width: the modules a column beside the chat on a wide
        // column, under it on a narrow one (#945).
        <div className={`first-day-layout${modules.length > 0 ? " has-modules" : ""}`}>
          {/* A Team of its own: the conversation opens at that Team's saved place. */}
          <FirstDayConversation
            key={me.team ?? ""}
            firstDay={conversation.firstDay}
            start={conversation.start}
            headingRef={headingRef}
            busy={busy}
            line={line}
            placeLine={placeLine}
            onHide={() => void save(true)}
            onPlace={savePlace}
            onLeave={leave}
          />
          {modules.length > 0 && <YourModules cards={modules} />}
        </div>
      )}
      {shown !== null && !shown.firstDay.dismissed && me.role !== "admin" && (
        <FirstDay
          firstDay={shown.firstDay}
          link={shown.link}
          hasLaptopProfile={shown.hasLaptopProfile}
          team={me.team}
          headingRef={headingRef}
          connectRef={connectRef}
          busy={busy}
          line={line}
          onHide={() => void save(true)}
          linkStep={{
            getToken,
            team: me.team,
            onSessionEnded,
            refreshMe,
            stillIn,
            onLinked,
            onHasLaptopProfile: readAgainForProfile,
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
      {/* With the conversation hidden, an Admin's started modules stay, under Show your first day again (#945). */}
      {conversation === null && modules.length > 0 && <YourModules cards={modules} />}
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
        />
      )}
      {(adminLinkStep || adminConnect !== null) && (
        // An Admin's first day has no link step (#945), so once it's hidden the link waits here, as on a Lead's or a
        // Member's first day: a typed link stays, unverified, until Guard Local verifies it (#849), and with a Laptop
        // profile the Connect step takes the form's place (#910). The Connect step shows here whenever they have a
        // profile, the conversation shown or not and linked or not, as Guard's laptop step links to it (#1214).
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

/** A Lead's or a Member's first day: what Warden collects, the link step and where to go next. */
function FirstDay({
  headingRef,
  connectRef,
  ...props
}: {
  firstDay: FirstDayBody;
  link: PseudonymLinkBody | null;
  /** With a Laptop profile, the Connect step takes the typed-link form's place; a link they have still shows. */
  hasLaptopProfile: boolean;
  team: string | null;
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** The Connect step's heading: focused once a read again after a 409 `has_laptop_profile` shows the step. */
  connectRef: RefObject<HTMLHeadingElement | null>;
  busy: boolean;
  line: string | null;
  onHide: () => void;
  linkStep: LinkStepProps;
}) {
  const id = useId();
  return (
    <section className="card first-day" aria-labelledby={`${id}-heading`}>
      {/* Focusable from code only: Show your first day again brings focus back here. */}
      <h2 id={`${id}-heading`} ref={headingRef} tabIndex={-1}>
        Your first day
      </h2>
      <h3 id={`${id}-collects`}>What Warden collects about you</h3>
      <ul className="first-day-lines" aria-labelledby={`${id}-collects`}>
        <li>
          When the agent hook is on, it sends what your coding agent does, at your Team's Privacy
          tier: {TIER_WORDS[props.firstDay.privacyTier]}
        </li>
        <li>Warden redacts what arrives, whatever the tier.</li>
        <li>
          Your laptop user name is never stored. Warden keeps a pseudonym made from it, and other
          people in your Team see only the pseudonym.
        </li>
        <li>
          A flag on a session means your agent's setup didn't cover something, not that you did
          wrong.
        </li>
      </ul>
      {(props.link !== null || !props.hasLaptopProfile) && (
        <LinkStep {...props.linkStep} link={props.link} />
      )}
      {props.hasLaptopProfile && props.team !== null && (
        <ConnectStep team={props.team} headingRef={connectRef} />
      )}
      <h3 id={`${id}-next`}>Where to go next</h3>
      <ul className="next-steps" aria-labelledby={`${id}-next`}>
        <li>
          <a href="/findings">Findings: what's open in your Team's code</a>
        </li>
        <li>
          <a href="/overview">Overview: where your Team is on the journey</a>
        </li>
      </ul>
      <div className="first-day-end">
        {/* Busy, not disabled: a disabled button drops focus, and a screen reader loses its place. */}
        <button
          type="button"
          className="secondary"
          aria-busy={props.busy || undefined}
          aria-disabled={props.busy || undefined}
          onClick={props.onHide}
        >
          Hide this
        </button>
        {props.line !== null && (
          <p className="notice me-line" role="alert">
            {props.line}
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * "Link your laptop" (story 5): the person's laptop user name, sent once, makes the pseudonym the hook stores for
 * them. The name is held only in the field until the call answers, and never shown back; once linked, the page says
 * when, and the pseudonym's first 8 hex digits.
 */
function LinkStep(props: LinkStepProps & { link: PseudonymLinkBody | null }) {
  const id = useId();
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
      <h3 id={`${id}-heading`}>Link your laptop</h3>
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
            aria-labelledby={`${id}-heading`}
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
 * form's place, the two commands to run on their laptop (`GuardLocalCommands`, which Setup shows too; #1222). Its
 * heading is Me's `#connect-laptop` anchor (#1214): Me shows one Connect step at most, a Lead's or a Member's or an
 * Admin's.
 */
function ConnectStep({
  team,
  headingRef,
}: {
  team: string;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  return (
    <>
      {/* Focusable from code only: a Link refused for a profile given since the page was read brings focus here. */}
      <h3 id={CONNECT_LAPTOP_ANCHOR} ref={headingRef} tabIndex={-1}>
        Connect your laptop
      </h3>
      <p>
        Your Team gave you a Laptop profile, so Guard Local runs on the laptop you code on (Linux or
        macOS). Run these in a terminal there, as yourself, not with sudo.
      </p>
      <GuardLocalCommands team={team} labelledBy={CONNECT_LAPTOP_ANCHOR} />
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

/**
 * Your sessions' line with no link: where to link, or with a Laptop profile, where to connect (#910). An Admin's first
 * day is the conversation, which has no link step (#945): with a Laptop profile, the Connect step waits below whether
 * it shows or not (#1214), unless they have a Device of their own already, whose user name isn't linked (#1224);
 * without one, while it shows nothing points them to the link step, which waits below once it's hidden.
 */
function notLinkedWords(
  firstDayShown: boolean,
  hasLaptopProfile: boolean,
  admin: boolean,
  hasOwnDevice: boolean,
): string {
  if (admin) {
    if (hasLaptopProfile)
      return hasOwnDevice
        ? "Your laptop is connected, but its user name isn't linked to you yet, so its sessions can't show here."
        : "Connect your laptop below to see your sessions here.";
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
}: Pick<PageProps, "getToken" | "onSessionEnded" | "panel"> & {
  team: string | null;
  /** Whether Your first day, with its link step, shows above: hidden, the way to link starts at Show it again. */
  firstDayShown: boolean;
  /** With a Laptop profile, the person connects their laptop there rather than typing a link (#910). */
  hasLaptopProfile: boolean;
  /** An Admin's first day is the conversation, which has no link step (#945), so nothing points them to one. */
  admin: boolean;
  /**
   * Whether an Admin has a Device of their own in the Team, as Guard's laptop step reads it (#1224): only the line's
   * words follow it, so its answer never reads the sessions again. False for anyone else, and until it answers.
   */
  hasOwnDevice: boolean;
  /** Called once the read answers, whatever it answers: Me lands on an anchor under the list only then (#1214). */
  onAnswered: () => void;
}) {
  const id = useId();
  const read = useCallback(() => askInTeam(getToken, team, fetchMySessions), [getToken, team]);
  const call = useWardenCall<MySessionsResult>(read, onSessionEnded);
  const answer =
    call.result !== "loading" && call.result.kind === "my-sessions" ? call.result : null;
  const answered = call.result !== "loading";
  useEffect(() => {
    if (answered) onAnswered();
  }, [answered, onAnswered]);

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
        <p>{notLinkedWords(firstDayShown, hasLaptopProfile, admin, hasOwnDevice)}</p>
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
        <dd>{timeOrNone(session.judged_at, NOT_JUDGED)}</dd>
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
