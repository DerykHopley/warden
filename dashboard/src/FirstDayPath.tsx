// An Admin's first day on Me as a numbered path (spec #1275, slice 6a, #1358), in place of the chat: the column of
// steps, and the card of the step it shows, with why it matters, what the Admin gets and its one link. Which steps are
// done, and where it opens, are the path model's (`firstDayPath`, first-day-path.ts); the words round each step are
// here. Looking at another step is never stored: a reload opens at `opensAt` again.
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import {
  stepsBeside,
  type FirstDayPath as Path,
  type PathStep,
  type PathStepId,
} from "./first-day-path.ts";

/** The words round one step: why it matters, what the Admin gets, its button, and what it means (steps 2 to 4). */
type StepWords = { why: string; get: string; button: string; means?: string };

const SCAN_WHY =
  "Press Scan now under Repos. Warden checks each Repo for secrets, agent permissions and agent tools.";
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

/** A step's words: once a Scan ran, step 3 is "See your Findings", and its button says so. */
function wordsOf(step: PathStep): StepWords {
  const words = ADMIN_WORDS[step.id] ?? { why: "", get: "", button: step.title };
  return step.id === "first-scan" && step.done ? { ...words, button: step.title } : words;
}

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

export function FirstDayPath({
  path,
  headingRef,
  busy,
  line,
  onHide,
}: {
  path: Path;
  /** "Your first day": focusable from code only, so Show your first day again brings focus back here. */
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** A hide still sending: the button is busy, and a second press sends nothing (Me's). */
  busy: boolean;
  /** A hide the server didn't take, said under the button. */
  line: string | null;
  onHide: () => void;
}) {
  const id = useId();
  // The step the Admin chose to look at, or null for where the path opens. Never saved.
  const [viewing, setViewing] = useState<PathStepId | null>(null);
  const last = path.steps[path.steps.length - 1]!;
  const shown = path.steps.find((step) => step.id === viewing) ?? path.opensAt ?? last;
  const { previous, next } = stepsBeside(path, shown.id);
  const words = wordsOf(shown);

  // Next, Previous and Back may go as they're pressed, so focus moves to the card's title, which says where it is now.
  const titleRef = useRef<HTMLHeadingElement>(null);
  const focusTitle = useRef(false);
  useEffect(() => {
    if (!focusTitle.current) return;
    focusTitle.current = false;
    titleRef.current?.focus();
  });
  const show = (step: PathStepId | null, moveFocus: boolean) => {
    focusTitle.current = moveFocus;
    setViewing(step);
  };
  const back = path.current !== null && shown.id !== path.current.id ? path.current : null;

  return (
    <section className="first-day first-day-path" aria-labelledby={`${id}-heading`}>
      {/* Focusable from code only: Show your first day again brings focus back here. */}
      <h2 id={`${id}-heading`} ref={headingRef} tabIndex={-1}>
        Your first day
      </h2>
      <div className="path-body">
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
                <span>{step.title}</span>
                {step.done && <span className="visually-hidden"> (done)</span>}
              </button>
            </li>
          ))}
        </ol>
        <div className="path-main">
          <section className="card path-card" aria-labelledby={`${id}-step`}>
            <p className="path-kicker">
              Step {shown.number} of {path.steps.length}
              {shown.done && " · done"}
            </p>
            {/* Focusable from code only: Next, Previous and Back bring focus here. */}
            <h3 id={`${id}-step`} ref={titleRef} tabIndex={-1}>
              {shown.title}
            </h3>
            <p>{words.why}</p>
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
            {words.means !== undefined && (
              // A step of its own each: one opened stays with its step, never carried to the next.
              <details key={shown.id} className="path-means">
                <summary>What does this mean?</summary>
                <p>{words.means}</p>
              </details>
            )}
            <p className="path-get">
              {shown.done ? (
                "Done."
              ) : (
                <>
                  <strong>What you'll get:</strong> {words.get}
                </>
              )}
            </p>
            <div className="path-actions">
              <a className="path-button primary" href={shown.href}>
                {words.button}
              </a>
              {back !== null && (
                <button type="button" className="secondary" onClick={() => show(null, true)}>
                  Back to step {back.number}
                </button>
              )}
            </div>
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
