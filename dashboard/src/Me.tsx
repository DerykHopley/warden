// The Me page (People spec #561, stories 5 to 7): the person's own first day in their Team. What Warden collects about
// them, at the Team's Privacy tier; the link step, which ties their laptop user name to their pseudonym; and where to go
// next. They hide the section, and bring it back. It never names another person. Each read and write is sent only once
// /api/me confirms the Team the page was opened in, with the token that answer was asked with (#603).
import type { FirstDayBody, PseudonymLinkBody } from "@warden/contracts";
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
import type { PageProps } from "./App.tsx";
import { dayWords } from "./date-words.ts";
import { claimPseudonym, fetchFirstDay, fetchPseudonymLink, setFirstDayDismissed } from "./me.ts";
import { TIER_WORDS } from "./privacy-tier.ts";
import { askInTeam, writeInTeam, type TeamCheckRefused } from "./products.ts";
import { CallRefused, TeamRefused, useWardenCall } from "./warden-call.tsx";

/** A hide or a show the server didn't take. */
const NOT_SAVED = "Warden couldn't save that. Try again.";

/** The link step's 400: the server couldn't make a pseudonym from what was typed. */
const ENTER_USER_NAME = (
  <>
    Enter the user name <code>echo $USER</code> prints.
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

export function MePage({ getToken, me, onSessionEnded, refreshMe }: PageProps) {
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
  }

  const onLinked = useCallback(
    (link: PseudonymLinkBody) =>
      setResult((old) => (old !== "loading" && old.kind === "page" ? { ...old, link } : old)),
    [setResult],
  );

  const shown = page.result !== "loading" && page.result.kind === "page" ? page.result : null;

  return (
    <>
      <h1>Me</h1>
      {page.result === "loading" && <p className="muted">Loading your page…</p>}
      {page.result !== "loading" && <CallRefused result={page.result} onRetry={page.retry} />}
      {page.result !== "loading" && <TeamRefused result={page.result} />}
      {shown !== null && !shown.firstDay.dismissed && (
        <FirstDay
          firstDay={shown.firstDay}
          link={shown.link}
          role={me.role}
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
      <ul className="next-steps" aria-labelledby={`${id}-next`}>
        <li>
          <a href="/findings">Findings: what's open in your Team's code</a>
        </li>
        <li>
          <a href="/overview">Overview: where your Team is on the journey</a>
        </li>
        {props.role === "admin" && (
          <li>
            <a href="/setup">Setup: connect GitHub and turn on the agent hook</a>
          </li>
        )}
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
  const [line, setLine] = useState<ReactNode>(null);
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
                What <code>echo $USER</code> prints on the laptop you code on.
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
        </>
      )}
    </>
  );
}
