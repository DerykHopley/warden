// Every Role's first day on Me as a numbered path (spec #1275: an Admin's, slice 6a, #1358; a Member's and a Lead's,
// slice 7a, #1378), in place of the chat: the column of steps, and the card of the step it shows, with why it matters,
// what the person gets and its one link, or the step's own action in its place (a Member's step 2, Me's link form or
// Connect step); once every required step is done, a You're set up card under it says what's next, by Role (story 12,
// #1391); under the column, one line on what Warden reads and keeps, linked to the README (story 13, #1401). Which
// steps are done, and where it opens, are the path model's (`firstDayPath`, first-day-path.ts);
// the words round each step are here. Looking at another step is never stored: a reload opens at `opensAt` again, or
// at the step an address on Me names (`/me#connect-laptop`), as a move to that address does while the path shows.
import { startsScans, type Role } from "@warden/contracts";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { moduleWithTag } from "./finding-words.ts";
import {
  stepsBeside,
  type FirstDayPath as Path,
  type PathStep,
  type PathStepId,
} from "./first-day-path.ts";
import { REPOS_ANCHOR, WRITE_ANCHOR } from "./github-setup.ts";
import { HOOK_ANCHOR } from "./hook.ts";
import { README_KEEPS_URL } from "./install-cards.ts";
import { ME_PAGE } from "./landing.ts";
import { LAPTOP_PROFILES_ANCHOR } from "./laptop-profiles.ts";
import { CATALOGUES_ANCHOR } from "./vouch.ts";

/**
 * The words round one step: why it matters, what the person gets, its button (none for a step whose action is in its
 * card), what it means (all but an Admin's step 1), and a line said while it isn't done.
 */
type StepWords = { why: string; get: string; button?: string; means?: string; notYet?: ReactNode };

const SCAN_WHY =
  "Press Scan now under Repos. Warden checks each Repo for secrets, agent permissions and agent tools.";
/** An Admin's step 3 once Done, when it's "See your Findings" (#1388). */
const SCANNED_WHY =
  "See what Warden found in your Repos, worst first. Scan again any time from Setup.";
const SCAN_MEANS =
  "Warden checks with rules, not an AI model. It changes nothing in your Repos. Only your Team sees the Findings.";

/** An Admin's four steps' words (#1358), as the spec's grilling settled them (Q29); Roles in GLOSSARY's words. */
const ADMIN_WORDS: Partial<Record<PathStepId, StepWords>> = {
  "connect-github": {
    why: "Install Warden's GitHub app on your Organization. Warden only reads: it never changes your code.",
    get: "Warden can see your Repos.",
    button: "Connect GitHub on Setup",
  },
  "choose-repos": {
    why: "Pick the Repos Warden should watch. You can change them any time.",
    get: "The list of Repos Warden watches.",
    button: "Choose Repos on Setup",
    means: "Only these Repos are scanned. Change them any time on Setup.",
  },
  "first-scan": {
    why: SCAN_WHY,
    get: "What Warden checked, and what it found, worst first, with why each Finding matters and how to fix it.",
    button: "Scan now on Setup",
    means: SCAN_MEANS,
  },
  invite: {
    why: "Invite the people who build with you, as Members or Leads.",
    get: "Your Team sees its own Findings, and can link their laptops.",
    button: "Invite on People",
    means:
      "A Member sees everything, asks Ask Warden, starts Spot runs and opens Fix PRs, and can only propose Accepted or False positive. A Lead also accepts risk, marks False positives, confirms or moves fixes, reopens Findings, approves Proposals and reviews Verdicts. An Admin also controls what Warden may collect and change, such as people and their Roles, the GitHub write grant and the Privacy tier. Each person's agent sessions show under a pseudonym.",
  },
};

/**
 * A Member's and a Lead's two steps' words (#1378): their Team's Findings, then their own laptop. Step 2 has no button:
 * its card holds the link form or the Connect step, and its What does this mean? holds what Warden collects about them
 * (Me's, at the Team's Privacy tier).
 */
const MEMBER_WORDS: Partial<Record<PathStepId, StepWords>> = {
  "see-findings": {
    why: "See what Warden found in your Team's Repos, so you know what's open in the code you work on.",
    get: "What Warden found, worst first, with why each Finding matters and how to fix it.",
    button: "See your Team's Findings",
    means: SCAN_MEANS,
  },
  "link-laptop": {
    why: "Optional: link the laptop you code on, so your own Agent sessions show on this page, under a pseudonym.",
    get: "Your Agent sessions on this page, each with anything Warden flagged in it.",
  },
};

/**
 * A Member's and a Lead's step 1 line while their Team has no Scan (#1388, #1533), by who can start one: a Member waits
 * for their Admin; a Lead runs it herself with Scan now on Setup, as Findings' line says, once there are Repos to Scan,
 * and before then waits for an Admin to choose them.
 */
function seeFindingsNotYet(role: Role, reposChosen: boolean): ReactNode {
  if (!startsScans(role)) return "Waiting on your Admin's first Scan.";
  if (!reposChosen) {
    return "Nothing to see yet: your Team's Findings show once an Admin has chosen its Repos and its first Scan has run.";
  }
  return (
    <>
      Nothing to see yet: your Team's Findings show once its first Scan has run. You can run it:{" "}
      <a href={`/setup#${REPOS_ANCHOR}`}>Scan now</a> on Setup.
    </>
  );
}

/**
 * A step's words, by the Role reading them and the Team's Repos (#1388): once a Scan ran, an Admin's step 3 is "See your
 * Findings", and its why line and button say so; a Member's and a Lead's step 1, while it waits on the Team's first
 * Scan, says what its Findings wait for.
 */
function wordsOf(step: PathStep, role: Role, reposChosen: boolean): StepWords {
  const words = ADMIN_WORDS[step.id] ??
    MEMBER_WORDS[step.id] ?? { why: "", get: "", button: step.title };
  if (step.id === "first-scan" && step.done) {
    return { ...words, why: SCANNED_WHY, button: step.title };
  }
  if (step.id === "see-findings" && step.waiting) {
    return { ...words, notYet: seeFindingsNotYet(role, reposChosen) };
  }
  return words;
}

/** The anchor on Me a step's link names (`/me#connect-laptop`), which its card carries; none for another page's. */
function anchorOf(step: PathStep): string | undefined {
  const prefix = `${ME_PAGE}#`;
  return step.href.startsWith(prefix) ? step.href.slice(prefix.length) : undefined;
}

/** The step whose anchor on Me an address's hash (`#connect-laptop`) names, if any. */
function stepAt(steps: readonly PathStep[], hash: string): PathStep | undefined {
  return steps.find((step) => anchorOf(step) !== undefined && `#${anchorOf(step)}` === hash);
}

/**
 * What Me puts inside a step's card: its action, what its What does this mean? holds, and how its card shows (an
 * Admin's Scan step, #1390).
 */
export type StepParts = {
  /** Given the card title's id, so a form in it is named by the title. */
  action?: (titleId: string) => ReactNode;
  means?: ReactNode;
  /** The action stands in for What you'll get: a step that isn't Done says nothing of what the person gets. */
  replacesGet?: boolean;
  /**
   * The step's button is gone (a Scan under way on a step not Done: there's nothing to press until it ends, or until
   * the start says it's Done).
   */
  noButton?: boolean;
  /** Said after "Done." once the step is Done (the last Scan's counts in one sentence, `checkedLine`). */
  doneWords?: string;
  /**
   * The card stays on this step while it's where the path opens, even once the path's start moves on, for as long as
   * it holds: meanwhile it moves only when the person moves it (column, Previous, Next, Back).
   */
  holds?: boolean;
  /**
   * A second, secondary button beside the step's own while it isn't Done, that does the step by skipping it (an
   * Admin's "It's just me for now", #1533). Busy, not disabled, while its press sends.
   */
  skip?: { label: string; onPress: () => void; busy?: boolean };
};

/** Step 1's trust box (story 2): what the GitHub app lets Warden do, what it keeps, and what the Admin chooses. */
const TRUST: [string, string][] = [
  ["Warden can:", "read your Repos' code to check it."],
  [
    "Warden can't:",
    "change your code, or see issues, pull requests, settings or your Organization's members.",
  ],
  [
    "It keeps:",
    "no copy of your code. A Finding keeps only the file, the line and a masked snippet, never a secret's value.",
  ],
  [
    "You choose:",
    'which Repos it sees: on GitHub, pick "Only select repositories". Uninstall it any time on GitHub, and access ends at once.',
  ],
];

/** The line under the steps (story 13, #1401), before its link to the README's "What Warden reads and keeps". */
const KEEPS_LINE = "Read-only · keeps no copy of your code · uninstall any time.";

/** One thing to do next once the path is done: its link, the line under it, and what it means, if it says. */
type NextItem = { title: string; href: string; line: string; means?: string };

/** An Admin's Next, you could… (story 12, #1391), in the spec's order. */
const NEXT_ADMIN: NextItem[] = [
  {
    title: "Let Warden open Fix PRs",
    href: `/setup#${WRITE_ANCHOR}`,
    line: "Give Warden write access, and it opens a pull request for the Findings it can fix.",
    means:
      "A separate app with write access. It only opens a branch and a pull request for a Finding it can fix. Nothing reaches your default branch until you merge it.",
  },
  {
    title: "Turn on the agent hook",
    href: `/setup#${HOOK_ANCHOR}`,
    line: "See what your coding agents do, and catch risky sessions.",
  },
  {
    title: "Install Guard Local",
    href: `/setup#${LAPTOP_PROFILES_ANCHOR}`,
    line: "Check each tool call your agents make on your Team's laptops, before it runs.",
  },
  {
    // Each module's name with its tag (#1527).
    title: `${moduleWithTag("patch")}: add a Product`,
    href: "/products",
    line: "Know when software you ship has a known vulnerability.",
  },
  {
    title: `${moduleWithTag("vouch")}: turn on a Catalogue`,
    href: `/setup#${CATALOGUES_ANCHOR}`,
    line: "See how ready you are for an audit, like TISAX or ISO 27001.",
  },
];

/** A Lead's Next, you could…: the Overview alone. */
const NEXT_LEAD: NextItem[] = [
  {
    title: "See the Overview",
    href: "/overview",
    line: "Where your Team is, and whether you're ready for an audit.",
  },
];

/** A Member's card has no list: this one line. */
const MEMBER_SET_UP = "Your Team's Findings and your sessions are here whenever you need them.";

/** The card under the step card once every required step is done (story 12, #1391): what's next, by Role. */
function SetUpCard({ role }: { role: Role }) {
  const id = useId();
  const next = role === "admin" ? NEXT_ADMIN : role === "lead" ? NEXT_LEAD : null;
  return (
    <section className="card path-set-up" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>You're set up</h3>
      {next === null ? (
        <p>{MEMBER_SET_UP}</p>
      ) : (
        <>
          <p id={`${id}-next`}>Next, you could…</p>
          <ul className="set-up-next" aria-labelledby={`${id}-next`}>
            {next.map((item) => (
              <li key={item.href}>
                <a href={item.href}>{item.title}</a>
                <p className="muted">{item.line}</p>
                {item.means !== undefined && (
                  <details className="path-means">
                    <summary>What does this mean?</summary>
                    <p>{item.means}</p>
                  </details>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

export function FirstDayPath({
  role,
  path,
  reposChosen,
  headingRef,
  busy,
  line,
  onHide,
  parts = {},
}: {
  /** Whose path: once it's done, You're set up says what's next for this Role. */
  role: Role;
  path: Path;
  /** The start read's: whether the Team has Repos to Scan, so a Lead's step 1 can point her at Scan now (#1388). */
  reposChosen: boolean;
  /** "Your first day": focusable from code only, so Show your first day again brings focus back here. */
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** A hide still sending: the button is busy, and a second press sends nothing (Me's). */
  busy: boolean;
  /** A hide the server didn't take, said under the button. */
  line: string | null;
  onHide: () => void;
  /** What Me puts inside each step's card, by step (a Member's and a Lead's step 2, #1378). */
  parts?: Partial<Record<PathStepId, StepParts>>;
}) {
  const id = useId();
  // The step the person chose to look at, or null for where the path opens. Never saved. Opened at an address on Me
  // that a step's link names (`/me#connect-laptop`), it starts at that step (#1378).
  const [viewing, setViewing] = useState<PathStepId | null>(
    () => stepAt(path.steps, location.hash)?.id ?? null,
  );
  // Moved to such an address while the path shows, it moves to that step, then brings its card into view (#1378
  // review). The step is shown at once (flushSync), so the card carries the anchor before Me's own landing looks for it.
  const steps = useRef(path.steps);
  useEffect(() => {
    steps.current = path.steps;
  });
  const cardRef = useRef<HTMLElement>(null);
  useEffect(() => {
    function onHashChange() {
      const step = stepAt(steps.current, location.hash);
      if (step === undefined) return;
      flushSync(() => setViewing(step.id));
      cardRef.current?.scrollIntoView();
    }
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  const last = path.steps[path.steps.length - 1]!;
  // A step that holds the card while it's where the path opens (a Scan under way, or its result, #1390) is noted apart
  // from the person's own pick, while rendering, so a start read that moves `opensAt` on leaves the card where it is,
  // and the card lets go once the step no longer holds (#1390 review).
  const opened = path.opensAt ?? last;
  const [held, setHeld] = useState<PathStepId | null>(null);
  if (held !== null && parts[held]?.holds !== true) setHeld(null);
  else if (held === null && viewing === null && parts[opened.id]?.holds === true)
    setHeld(opened.id);
  const shown = path.steps.find((step) => step.id === (viewing ?? held)) ?? opened;
  const { previous, next } = stepsBeside(path, shown.id);
  const words = wordsOf(shown, role, reposChosen);
  const {
    means = words.means,
    replacesGet = false,
    noButton = false,
    doneWords,
    skip: skipPart,
  } = parts[shown.id] ?? {};
  const button = noButton ? undefined : words.button;
  const skip = shown.done ? undefined : skipPart;

  // Next, Previous and Back may go as they're pressed, so focus moves to the card's title, which says where it is now.
  const titleRef = useRef<HTMLHeadingElement>(null);
  const focusTitle = useRef(false);
  useEffect(() => {
    if (!focusTitle.current) return;
    focusTitle.current = false;
    titleRef.current?.focus();
  });
  // The person's move ends a hold: Back goes where the path opens now.
  const show = (step: PathStepId | null, moveFocus: boolean) => {
    focusTitle.current = moveFocus;
    setViewing(step);
    setHeld(null);
  };
  // Back goes where the path opens: the current step, or past a waiting one (#1533) to where Me opens instead.
  const home = path.current?.waiting === true ? path.opensAt : path.current;
  const back = home !== null && shown.id !== home.id ? home : null;

  return (
    <section className="first-day first-day-path" aria-labelledby={`${id}-heading`}>
      {/* Focusable from code only: Show your first day again brings focus back here. */}
      <h2 id={`${id}-heading`} ref={headingRef} tabIndex={-1}>
        Your first day
      </h2>
      <div className="path-body">
        <div className="path-column">
          <ol className="path-steps" aria-label="Your steps">
            {path.steps.map((step) => (
              <li key={step.id}>
                <button
                  type="button"
                  className="path-step"
                  aria-current={step.id === shown.id ? "step" : undefined}
                  onClick={() => show(step.id, false)}
                >
                  {/* The mark is drawn from data-mark in CSS, so it adds no words to the step's name. */}
                  <span
                    className={`step-mark${step.done ? " is-done" : ""}`}
                    data-mark={step.done ? "✓" : String(step.number)}
                    aria-hidden="true"
                  />
                  <span>
                    {step.title}
                    {step.optional && <span className="step-optional"> (optional)</span>}
                    {step.skipped && <span className="step-optional"> · skipped</span>}
                  </span>
                  {step.done && <span className="visually-hidden"> (done)</span>}
                </button>
              </li>
            ))}
          </ol>
          {/* Story 13 (#1401): what Warden reads and keeps, for every Role and on every step. Outside the list: it
              isn't a step. */}
          <p className="path-keeps">
            <span>{KEEPS_LINE}</span> <a href={README_KEEPS_URL}>What Warden reads and keeps</a>
          </p>
        </div>
        <div className="path-main">
          {/* A step whose link names an anchor on Me carries it, so the address lands on its card (#1378). */}
          <section
            className="card path-card"
            id={anchorOf(shown)}
            ref={cardRef}
            aria-labelledby={`${id}-step`}
          >
            <p className="path-kicker">
              Step {shown.number} of {path.steps.length}
              {shown.done
                ? " · done"
                : shown.waiting
                  ? " · waiting"
                  : shown.optional && " · optional"}
            </p>
            {/* Focusable from code only: Next, Previous and Back bring focus here. */}
            <h3 id={`${id}-step`} ref={titleRef} tabIndex={-1}>
              {shown.title}
            </h3>
            <p className="path-why">{words.why}</p>
            {!shown.done && words.notYet !== undefined && <p className="muted">{words.notYet}</p>}
            {shown.id === "connect-github" && (
              <>
                <dl className="path-trust">
                  {TRUST.map(([term, said]) => (
                    <div key={term}>
                      <dt>{term}</dt>
                      <dd>{said}</dd>
                    </div>
                  ))}
                </dl>
                <p className="muted">
                  You need to be an owner of your GitHub Organization. If you're not, GitHub asks an
                  owner to approve it, and this step shows done once they have.
                </p>
              </>
            )}
            {means !== undefined && (
              // A step of its own each: one opened stays with its step, never carried to the next.
              <details key={`means-${shown.id}`} className="path-means">
                <summary>What does this mean?</summary>
                {typeof means === "string" ? <p>{means}</p> : means}
              </details>
            )}
            {(shown.done || !replacesGet) && (
              <p className="path-get">
                {shown.done ? (
                  doneWords === undefined ? (
                    "Done."
                  ) : (
                    `Done. ${doneWords}`
                  )
                ) : (
                  <>
                    <strong>What you'll get:</strong> {words.get}
                  </>
                )}
              </p>
            )}
            {path.steps.map((step) => {
              const action = parts[step.id]?.action;
              // Each step's action stays mounted, hidden while another step's card shows, so a Link under way keeps its
              // busy state, its answer's line and an opened How do I find it? across Previous and Next (#1378 review).
              // Keyed by its step, so one step's form never shows in another's card.
              return (
                action !== undefined && (
                  <div
                    className="path-action"
                    key={`action-${step.id}`}
                    hidden={step.id !== shown.id}
                  >
                    {action(`${id}-step`)}
                  </div>
                )
              );
            })}
            {(button !== undefined || skip !== undefined || back !== null) && (
              <div className="path-actions">
                {button !== undefined && (
                  // A waiting step's link still opens its page, but isn't the thing to do next (#1533).
                  <a
                    className={`path-button ${shown.waiting ? "secondary" : "primary"}`}
                    href={shown.href}
                  >
                    {button}
                  </a>
                )}
                {skip !== undefined && (
                  <button
                    type="button"
                    className="secondary"
                    aria-busy={skip.busy || undefined}
                    aria-disabled={skip.busy || undefined}
                    onClick={skip.onPress}
                  >
                    {skip.label}
                  </button>
                )}
                {back !== null && (
                  <button type="button" className="secondary" onClick={() => show(null, true)}>
                    Back to step {back.number}
                  </button>
                )}
              </div>
            )}
            {(previous !== null || next !== null) && (
              <div className="path-prevnext">
                {previous !== null && (
                  <button
                    type="button"
                    className="text-button path-previous"
                    onClick={() => show(previous.id, true)}
                  >
                    ← Previous step
                  </button>
                )}
                {next !== null && (
                  <button
                    type="button"
                    className="text-button path-next"
                    onClick={() => show(next.id, true)}
                  >
                    Next step →
                  </button>
                )}
              </div>
            )}
          </section>
          {path.done && <SetUpCard role={role} />}
          <div className="path-end">
            {/* Busy, not disabled: a disabled button drops focus, and a screen reader loses its place. */}
            <button
              type="button"
              className="text-button"
              aria-busy={busy || undefined}
              aria-disabled={busy || undefined}
              onClick={onHide}
            >
              I know my way around: show every page
            </button>
            {line !== null && (
              <p className="notice me-line" role="alert">
                {line}
              </p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
