// The Me page (People spec #561, stories 5 to 8): the person's own first day in their Team. What Warden collects about
// them, at the Team's Privacy tier; the link step, which ties their laptop user name to their pseudonym; and where to go
// next. They hide the section, and bring it back. Under it, Your sessions: their own Agent sessions, each Finding on
// them opening the detail card. It never names another person. Each read and write is sent only once /api/me confirms
// the Team the page was opened in, with the token that answer was asked with (#603).
import {
  MY_SESSIONS_LIMIT,
  type Finding,
  type FirstDayBody,
  type MeSession,
  type PseudonymLinkBody,
  type SessionOutcome,
} from "@warden/contracts";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  CHOOSE_A_TEAM,
  NOT_ANSWERING,
  sentence,
  TEAM_NOT_OPENED,
  tryAgainIn,
  type GetToken,
  type Refused,
  type TeamRefusal,
} from "./api.ts";
import { NOT_ENDED, NOT_JUDGED, timeOrNone } from "./agent-session.ts";
import type { PageProps } from "./App.tsx";
import { dayAndTimeWords, dayWords } from "./date-words.ts";
import { FINDING_GONE } from "./decisions.ts";
import { usePanelFindingFocus } from "./finding-focus.ts";
import {
  firstDaySteps,
  NOTHING_STARTED,
  readTeamStart,
  type Step,
  type TeamStart,
} from "./first-day.ts";
import { shortId } from "./findings.ts";
import { HowToDisclosure } from "./HowToDisclosure.tsx";
// PROTOTYPE (#945): the chat guide's variants, throwaway.
import {
  MeChatGuidePrototype,
  PrototypeSwitcher,
  ProtoSessionsFold,
  readVariant,
} from "./MeChatGuide.prototype.tsx";
import {
  claimPseudonym,
  fetchFirstDay,
  fetchMySessions,
  fetchPseudonymLink,
  setFirstDayDismissed,
  type MySessionsResult,
} from "./me.ts";
import { TIER_WORDS } from "./privacy-tier.ts";
import { askInTeam, writeInTeam, type TeamCheckRefused } from "./products.ts";
import { SeverityPill } from "./SeverityPill.tsx";
import { CallRefused, TeamRefused, useWardenCall } from "./warden-call.tsx";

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

/** The page's one read: the first day and the person's link, or why they couldn't be read. */
type MeRead =
  { kind: "page"; firstDay: FirstDayBody; link: PseudonymLinkBody | null } | TeamRefusal | Refused;

/** Reads the first day and the link with one confirmed token; the first refusal is the page's. */
async function readPage(getToken: GetToken): Promise<MeRead> {
  const [day, link] = await Promise.all([fetchFirstDay(getToken), fetchPseudonymLink(getToken)]);
  if (day.kind !== "first-day") return day;
  if (link.kind !== "link") return link;
  const { dismissed, privacyTier } = day;
  return { kind: "page", firstDay: { dismissed, privacyTier }, link: link.link };
}

/** The answers every Me write can get, which each acts on alike (`sayRefused`). */
type WriteRefused = TeamCheckRefused | TeamRefusal | Refused;

/**
 * Acts on a refused write and answers the words to say for it: a session that ended ends, with none; a 429 says when
 * to try again; no Team asks /api/me again, as People does for a Role; no answer says `notAnswering`.
 */
function sayRefused(
  result: WriteRefused,
  page: Pick<PageProps, "onSessionEnded" | "refreshMe">,
  notAnswering: string,
): string | null {
  switch (result.kind) {
    case "session-ended":
      page.onSessionEnded();
      return null;
    case "too-many-attempts":
    case "too-many-sign-ins":
      return tryAgainIn(result.retryAfter);
    case "no-team":
      page.refreshMe();
      return CHOOSE_A_TEAM;
    case "team-not-opened":
      return TEAM_NOT_OPENED;
    case "not-answering":
      return notAnswering;
  }
}

/** What takes focus once the next render lands: Show your first day again, or the section's heading. */
type FocusTarget = "show" | "heading";

/** The read of the Team's start for the module cards, or `off` while no first day shows. */
type StartRead = { kind: "start"; start: TeamStart } | { kind: "off" } | Refused;

/**
 * What an Admin's Team has started, for the module cards (#945), read only while `reading`. While a new read is under
 * way (Show your first day again), the last start read for the same Team stays, so the cards don't drop their Done.
 */
function useTeamStart(
  getToken: GetToken,
  team: string | null,
  reading: boolean,
  onSessionEnded: () => void,
): TeamStart {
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
  return answered ?? (last?.team === team ? last.start : NOTHING_STARTED);
}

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
  // A new Team drops the line at once: one Team's refusal never shows under another's Hide this.
  const [lineTeam, setLineTeam] = useState(me.team);
  if (lineTeam !== me.team) {
    setLineTeam(me.team);
    setLine(null);
  }
  const focusNext = useRef<FocusTarget | null>(null);
  const showRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const target = focusNext.current;
    focusNext.current = null;
    if (target === "show") showRef.current?.focus();
    if (target === "heading") headingRef.current?.focus();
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
    setResult((old) =>
      old !== "loading" && old.kind === "page"
        ? { ...old, firstDay: { dismissed: result.dismissed, privacyTier } }
        : old,
    );
    focusNext.current = result.dismissed ? "show" : "heading";
    // An Admin's header shows fewer pages while their first day shows (#945).
    if (me.role === "admin") refreshMe();
  }

  const onLinked = useCallback(
    (link: PseudonymLinkBody) =>
      setResult((old) => (old !== "loading" && old.kind === "page" ? { ...old, link } : old)),
    [setResult],
  );

  const shown = page.result !== "loading" && page.result.kind === "page" ? page.result : null;
  const start = useTeamStart(
    getToken,
    me.team,
    me.role === "admin" && shown !== null && !shown.firstDay.dismissed,
    onSessionEnded,
  );
  // PROTOTYPE (#945): an Admin whose first day shows gets the chat guide, in the variant ?variant= names.
  const [variant, setVariant] = useState(readVariant);
  const guide = me.role === "admin" && shown !== null && !shown.firstDay.dismissed;

  return (
    <>
      <h1>Me</h1>
      {page.result === "loading" && <p className="muted">Loading your page…</p>}
      {page.result !== "loading" && <CallRefused result={page.result} onRetry={page.retry} />}
      {page.result !== "loading" && <TeamRefused result={page.result} />}
      {guide && (
        <>
          <MeChatGuidePrototype
            variant={variant}
            start={start}
            firstDay={shown.firstDay}
            busy={busy}
            line={line}
            onHide={() => void save(true)}
          />
          <PrototypeSwitcher variant={variant} onChange={setVariant} />
        </>
      )}
      {!guide && shown !== null && !shown.firstDay.dismissed && (
        <FirstDay
          firstDay={shown.firstDay}
          link={shown.link}
          role={me.role}
          start={start}
          headingRef={headingRef}
          busy={busy}
          line={line}
          onHide={() => void save(true)}
          linkStep={{ getToken, team: me.team, onSessionEnded, refreshMe, stillIn, onLinked }}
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
      {shown !== null && (
        <ProtoSessionsFold variant={guide ? variant : "B"}>
          {/* A new link is a new list: linking in the link step asks for the sessions again, with no reload. */}
          <YourSessions
            key={shown.link?.pseudonym ?? ""}
            getToken={getToken}
            team={me.team}
            onSessionEnded={onSessionEnded}
            panel={panel}
            firstDayShown={!shown.firstDay.dismissed}
          />
        </ProtoSessionsFold>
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
};

function FirstDay({
  headingRef,
  ...props
}: {
  firstDay: FirstDayBody;
  link: PseudonymLinkBody | null;
  role: PageProps["me"]["role"];
  start: TeamStart;
  headingRef: RefObject<HTMLHeadingElement | null>;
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
      <LinkStep {...props.linkStep} link={props.link} />
      <h3 id={`${id}-next`}>Where to go next</h3>
      {props.role === "admin" ? (
        <ModuleCards start={props.start} />
      ) : (
        <ul className="next-steps" aria-labelledby={`${id}-next`}>
          <li>
            <a href="/findings">Findings: what's open in your Team's code</a>
          </li>
          <li>
            <a href="/overview">Overview: where your Team is on the journey</a>
          </li>
        </ul>
      )}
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

/** An Admin's "Where to go next" (#945): a card per module, each step a link in any order, then the invite step. */
function ModuleCards({ start }: { start: TeamStart }) {
  const id = useId();
  const { cards, invite } = firstDaySteps(start);
  return (
    <>
      <p className="muted">
        Start with any module, in any order. The header shows more pages as you start them, and all
        of them once you hide this.
      </p>
      <div className="module-cards">
        {cards.map((card) => (
          <section key={card.name} className="module-card" aria-labelledby={`${id}-${card.name}`}>
            <h4 id={`${id}-${card.name}`}>{card.name}</h4>
            <p>{card.gives}</p>
            <ol className="module-steps">
              {card.steps.map((step) => (
                <li key={step.words}>
                  <StepLink step={step} />
                </li>
              ))}
            </ol>
          </section>
        ))}
      </div>
      <p className="module-invite">
        For any module: <StepLink step={invite} />
      </p>
    </>
  );
}

/** A first-day step: its link, "(optional)" when it is, and Done once the Team's data says so. */
function StepLink({ step }: { step: Step }) {
  return (
    <>
      <a href={step.href}>{step.words}</a>
      {step.optional && " (optional)"}
      {step.done && (
        <>
          {" "}
          <span className="step-done">Done</span>
        </>
      )}
    </>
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
      default:
        setLine(sayRefused(result, props, NOT_ANSWERING));
    }
  }

  return (
    <>
      <h3 id={`${id}-heading`}>Link your laptop</h3>
      {props.link !== null ? (
        <p className="linked-line">
          Linked on <time dateTime={props.link.linkedAt}>{dayWords(props.link.linkedAt)}</time>.
          Your sessions show under the pseudonym <code>{props.link.pseudonym.slice(0, 8)}</code>.
        </p>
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
 * The ways to find the laptop user name, in the words of what the hook reads: the managed-settings block sends Claude
 * Code's `$USER` as `X-Warden-Developer`. macOS and Linux set it to the home folder's name; Windows sets `USERNAME`
 * instead, so a Windows laptop sends none unless `USER` is set there (README, "Turning on the agent hook"). The list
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
}: Pick<PageProps, "getToken" | "onSessionEnded" | "panel"> & {
  team: string | null;
  /** Whether Your first day, with its link step, shows above: hidden, the way to link starts at Show it again. */
  firstDayShown: boolean;
}) {
  const id = useId();
  const read = useCallback(() => askInTeam(getToken, team, fetchMySessions), [getToken, team]);
  const call = useWardenCall<MySessionsResult>(read, onSessionEnded);
  const answer =
    call.result !== "loading" && call.result.kind === "my-sessions" ? call.result : null;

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
          {firstDayShown
            ? "Link your laptop in Your first day to see your sessions here."
            : "Show your first day again, then link your laptop there to see your sessions here."}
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
