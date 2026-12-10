// The detail card's Fix PR section (docs/design.md: Fix PR section (Detail card)): a Guard Finding's Fix PR, asked
// when the card opens on it. Its link, who opened it and when; and, for an Open Finding on a Repo whose Rule and
// Location get a Fix PR, "Open a Fix PR" while the Team holds a write grant ("Open a new Fix PR" while one shows, after a
// line saying when, #1539). Without the button, one line says why (#1326), but for a
// Fixed Finding. Nothing shows while it asks, nor when there's nothing to show. A new Status (a decision, or the
// page's read after a 409) asks again and drops the earlier ask's answer; it drops the line too, but for a 409's. The
// Fix PR an open answered with stays shown through any read, until a read answers with a Fix PR of its own.
import { FIX_PR_WHY_NOT, type Finding, type FixPrBody, type Role } from "@warden/contracts";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { NOT_ANSWERING, sentence, TEAM_NOT_OPENED, tryAgainIn, type GetToken } from "./api.ts";
import { dayAndTimeWords } from "./date-words.ts";
import { FINDING_GONE } from "./decisions.ts";
import { openFixPrInTeam, readFixPrInTeam } from "./fix-pr.ts";
import { WRITE_ANCHOR } from "./github-setup.ts";
import { personName, type ClerkUser } from "./person-name.ts";
import { useRetryFocus, useWardenCall } from "./warden-call.tsx";

export const FIX_PR_FAILED = "Couldn't load the Fix PR.";

/**
 * No answer to the POST itself: it may have reached GitHub. The section reads the Fix PR again straight after,
 * so the line says what Warden does, not which button to press (#1564).
 */
export const MAYBE_OPENED =
  "Warden's server didn't answer, so a Fix PR may have been opened. Warden looked again: if it was, it shows here.";
/**
 * Before the button while a Fix PR shows (#1539): the card can't tell an open PR from one closed without merging
 * (`FixPrBody` holds no state), so the button stays, as "Open a new Fix PR", and this says when to press it.
 */
const NEW_FIX_PR_LINE =
  "Only if this one was closed without merging. While it's open, Warden gives back the same PR.";
/** A refusal with no words from the server. */
const REFUSED = "Warden refused this.";

/** A refusal's line: the server's words as a sentence, or REFUSED when it gave none. */
const refusalWords = (error: string | null) => (error === null ? REFUSED : sentence(error));

/**
 * The section's one line: what was done (focused), or why the open was refused. A Status change drops it, except a
 * 409's refusal (`outlastsChange`), which stays through the one change it may have caused.
 */
type Line = { kind: "done" | "refused"; text: string; outlastsChange?: boolean };

export function FixPrSection(props: {
  finding: Finding;
  /** The person's Role: null (not loaded) shows no button and no why-not line. Any Role may open a Fix PR. */
  role: Role | null;
  /** The signed-in person's user id: their own Fix PR reads "Opened by you". */
  userId: string | null;
  clerkUsers: Map<string, ClerkUser>;
  getToken: GetToken;
  /** A 409: the Finding (or its grant) changed, or may have: the page asks for it again. */
  onFindingChanged: () => void;
  /** A 404: the Team has no such Finding. */
  onFindingGone: () => void;
  onSessionEnded: () => void;
  /** The card's title (focusable, out of the Tab order): Retry's answer moves focus there when it shows nothing here. */
  cardTitleRef: RefObject<HTMLHeadingElement | null>;
}) {
  const { finding, getToken } = props;
  const { id, team, status } = finding;
  const assetKind = finding.asset.kind;
  const headingId = useId();
  const newLineId = useId();
  const call = useCallback(
    () => readFixPrInTeam(getToken, team, id, status, assetKind),
    [getToken, id, team, status, assetKind],
  );
  const { result, refresh } = useWardenCall(call, props.onSessionEnded);
  // Once a pressed Retry is answered and takes Retry away, focus goes to the section's heading, or to the card's title
  // when the answer shows nothing here, so the section and its heading go too (#737). One ref holds whichever shows:
  // the heading's ref sets it to the heading, and to the card's title once the heading goes. React sets refs in the
  // commit before any layout effect runs, as it does Retry's, so useRetryFocus reads the one that shows.
  const { cardTitleRef } = props;
  const retryFallback = useRef<HTMLHeadingElement>(null);
  const headingRef = useCallback(
    (heading: HTMLHeadingElement | null) => {
      retryFallback.current = heading ?? cardTitleRef.current;
    },
    [cardTitleRef],
  );
  const { retry, retryBusy, retryRef } = useRetryFocus(call, result, refresh, retryFallback);
  // The Fix PR a POST answered with, kept apart from the read: a read asked before it existed (a Status change's,
  // while the POST ran) answers with none, and mustn't hide it. A read that answers with a Fix PR shows that one.
  const [opened, setOpened] = useState<FixPrBody | null>(null);
  const [opening, setOpening] = useState(false);
  const openingNow = useRef(false);
  const [line, setLine] = useState<Line | null>(null);
  const [lineStatus, setLineStatus] = useState(status);
  if (lineStatus !== status) {
    setLineStatus(status);
    setLine(line?.outlastsChange === true ? { ...line, outlastsChange: false } : null);
  }
  const lineRef = useRef<HTMLParagraphElement>(null);
  const focusLine = useRef(false);

  useEffect(() => {
    if (!focusLine.current) return;
    focusLine.current = false;
    lineRef.current?.focus();
  });

  /**
   * One POST at a time: the button is busy while it runs, and a second press sends nothing. Busy is `aria-disabled`, not
   * `disabled`, so focus stays on it (a browser drops it from a disabled button to <body>, #585); Retry's too.
   */
  async function open() {
    if (openingNow.current) return;
    openingNow.current = true;
    setOpening(true);
    setLine(null);
    const answer = await openFixPrInTeam(getToken, team, id);
    openingNow.current = false;
    setOpening(false);
    const refused = (text: string) => setLine({ kind: "refused", text });
    switch (answer.kind) {
      case "opened":
      case "still-open": {
        const { fixPr } = answer;
        setOpened(fixPr);
        setLine({
          kind: "done",
          text:
            answer.kind === "opened"
              ? `Fix PR #${fixPr.number} opened.`
              : `Fix PR #${fixPr.number} is still open.`,
        });
        focusLine.current = true;
        return;
      }
      case "conflict":
        // An uninstalled write app (the server revoked its grant) hides the button; a Finding no longer Open drops it.
        // Either way the button pressed may go, so focus moves to the refusal rather than fall to the page.
        setLine({ kind: "refused", text: refusalWords(answer.error), outlastsChange: true });
        focusLine.current = true;
        refresh();
        props.onFindingChanged();
        return;
      case "refused":
        refused(refusalWords(answer.error));
        return;
      case "not-found":
        refused(FINDING_GONE);
        props.onFindingGone();
        return;
      case "too-many-fix-prs":
        refused(tryAgainIn(answer.retryAfter, "Fix PRs"));
        return;
      case "maybe-opened":
        refused(MAYBE_OPENED);
        refresh();
        return;
      case "not-answering":
        refused(NOT_ANSWERING);
        return;
      case "team-not-opened":
        refused(TEAM_NOT_OPENED);
        return;
      case "too-many-sign-ins":
        refused(tryAgainIn(answer.retryAfter));
        return;
      case "session-ended":
        props.onSessionEnded();
        return;
    }
  }

  const read = result !== "loading" && result.kind === "read" ? result : null;
  const fixPr = read?.fixPr ?? opened;
  // While a Fix PR shows, the button is "Open a new Fix PR", after a line saying when (#1539).
  const showsFixPr = fixPr !== null;
  const link =
    fixPr === null ? null : (
      <FixPrLink fixPr={fixPr} userId={props.userId} clerkUsers={props.clerkUsers} />
    );
  let shown: ReactNode = null;
  if (read !== null) {
    const showButton =
      read.fixable &&
      status === "open" &&
      assetKind === "repo" &&
      read.granted === true &&
      props.role !== null;
    // Its words depend on the Role, so it waits for the Role, as the button does.
    const whyNot = props.role === null ? null : whyNoFixPr(finding, read, props.role);
    if (fixPr !== null || showButton || whyNot !== null) {
      shown = (
        <>
          {link}
          {showButton && showsFixPr && (
            <p id={newLineId} className="fix-pr-new muted">
              {NEW_FIX_PR_LINE}
            </p>
          )}
          {showButton && (
            <div className="fix-pr-actions">
              <button
                type="button"
                className="secondary"
                aria-disabled={opening ? "true" : undefined}
                aria-busy={opening ? "true" : undefined}
                aria-describedby={showsFixPr ? newLineId : undefined}
                onClick={() => void open()}
              >
                {showsFixPr ? "Open a new Fix PR" : "Open a Fix PR"}
              </button>
            </div>
          )}
          {whyNot}
        </>
      );
    }
  } else if (
    result !== "loading" &&
    (result.kind === "not-answering" || result.kind === "too-many-attempts")
  ) {
    shown = (
      <>
        {link}
        <p className="fix-pr-failed">
          <span className="muted">
            {result.kind === "too-many-attempts" ? tryAgainIn(result.retryAfter) : FIX_PR_FAILED}
          </span>
          {/* Named apart from the Proposals' Retry, which can show in the same card. */}
          <button
            ref={retryRef}
            type="button"
            className="secondary"
            onClick={retry}
            aria-disabled={retryBusy ? "true" : undefined}
            aria-busy={retryBusy}
            aria-label="Retry the Fix PR"
          >
            Retry
          </button>
        </p>
      </>
    );
  } else if (result === "loading") {
    // A read still loading after a POST answered: the POST's Fix PR shows until the read does.
    shown = link;
  }
  // Waiting, a 404, an ended session, the Role not loaded, or a Fixed Finding with no Fix PR: no heading either.
  if (shown === null && line === null) return null;

  return (
    <section className="fix-pr-section" aria-labelledby={headingId}>
      {/* Takes focus after Retry, out of the Tab order. */}
      <h4 id={headingId} ref={headingRef} tabIndex={-1}>
        Fix PR
      </h4>
      {shown}
      {line !== null && (
        <p
          ref={lineRef}
          className={line.kind === "done" ? "card-line" : "card-line refused"}
          role={line.kind === "done" ? "status" : "alert"}
          tabIndex={-1}
        >
          {line.text}
        </p>
      )}
    </section>
  );
}

/**
 * Why the card shows no "Open a Fix PR" (#1326), as one muted line, or null when it needs none: a Fixed Finding (nothing
 * needs fixing), or one that gets the button. Asked in this order: not on a Repo, not fixable, not Open (Accepted or
 * False positive: reopen it), and no write grant.
 */
function whyNoFixPr(
  finding: Finding,
  read: { fixable: boolean; granted: boolean | null },
  role: Role,
): ReactNode {
  if (finding.status === "fixed") return null;
  if (finding.asset.kind !== "repo") return <p className="muted">{FIX_PR_WHY_NOT.notOnRepo}</p>;
  if (!read.fixable) return <p className="muted">{FIX_PR_WHY_NOT.notFixable}</p>;
  if (finding.status !== "open") {
    return (
      <p className="muted">
        {role === "member" ? FIX_PR_WHY_NOT.askToReopen : FIX_PR_WHY_NOT.reopen}
      </p>
    );
  }
  if (read.granted !== false) return null;
  if (role !== "admin") return <p className="muted">{FIX_PR_WHY_NOT.noGrant}</p>;
  return (
    <p>
      {/* Setup lands on its Grant write access heading (useLandOnAnchor). */}
      <a className="fix-pr-setup" href={`/setup#${WRITE_ANCHOR}`}>
        {FIX_PR_WHY_NOT.grantOnSetup}
      </a>
    </p>
  );
}

/** The Fix PR's link, in a new tab, and who opened it and when. Its URL is GitHub's (`FixPrBody` holds no other). */
function FixPrLink(props: {
  fixPr: FixPrBody;
  userId: string | null;
  clerkUsers: Map<string, ClerkUser>;
}) {
  const { fixPr } = props;
  const who =
    fixPr.opened_by === props.userId
      ? "you"
      : personName(fixPr.opened_by, props.clerkUsers.get(fixPr.opened_by));
  return (
    <>
      <p className="fix-pr-link">
        <a href={fixPr.url} target="_blank" rel="noopener noreferrer">
          Fix PR #{fixPr.number}
        </a>
      </p>
      <p className="fix-pr-opened muted">
        Opened by {who}, <time dateTime={fixPr.opened_at}>{dayAndTimeWords(fixPr.opened_at)}</time>
      </p>
    </>
  );
}
