// The landing hero's example Agent session (#1566, the owner's "Session, caught" of 2026-12-10): three steps an agent
// took, the Judge's line, the two Findings it raised, and the Fix PR for their cause, on the --panel surface. The words
// are `EXAMPLE_SESSION`'s (landing-session.ts), read from the Rules themselves.
//
// It plays one moment the first time it comes into view: the steps arrive one at a time, a caret blinks after the last,
// the Judge's line comes in, the flagged steps are underlined, the two Findings land, then the fix box. CSS draws the
// moment (styles.css, under `prefers-reduced-motion: no-preference`), so under reduced motion the card shows its final
// frame at once and nothing moves; the final frame is the card at rest either way. Play again replays it.
//
// The preview card for shared links (preview-card.html) shows the same card still, without its meta line and its
// unflagged step.
import { useEffect, useRef, useState } from "react";
import { EXAMPLE_SESSION } from "./landing-session.ts";
import { TickMark } from "./marks.tsx";

/**
 * Where the moment is: `waiting` until the card first comes into view (its arriving parts not drawn yet, under
 * no-preference alone, though a screen reader still reads them), then `playing`, which runs the moment once and rests
 * on its final frame.
 */
type Moment = "waiting" | "playing";

/** The card itself: `still` for the preview card, with no meta line, no unflagged step and no moment. */
function SessionCard({ still = false }: { still?: boolean }) {
  const steps = still
    ? EXAMPLE_SESSION.steps.filter((step) => step.flag !== undefined)
    : EXAMPLE_SESSION.steps;
  return (
    <>
      <div className="landing-session-head">
        <h2>Agent session</h2>
        <span className="landing-session-tag">Example</span>
      </div>
      {still ? null : <p className="landing-session-meta">{EXAMPLE_SESSION.meta}</p>}
      <ol className="landing-session-steps">
        {steps.map(({ tool, parts, flag }, index) => (
          <li key={index} className="landing-session-arrive">
            <span className="landing-session-tool">{tool}</span>{" "}
            <span
              className={
                index === steps.length - 1
                  ? "landing-session-cmd landing-session-caret"
                  : "landing-session-cmd"
              }
            >
              <span
                className={flag ? `landing-session-flag landing-session-flag-${flag}` : undefined}
              >
                {parts.map(({ text, muted }) =>
                  muted ? (
                    <span key={text} className="landing-session-hidden">
                      {text}
                    </span>
                  ) : (
                    text
                  ),
                )}
              </span>
            </span>
          </li>
        ))}
      </ol>
      <div className="landing-session-caught">
        <p className="landing-session-judge landing-session-arrive">{EXAMPLE_SESSION.judge}</p>
        <ul className="landing-session-findings">
          {EXAMPLE_SESSION.findings.map(({ ruleId, severity, title, word }) => (
            <li key={ruleId} className="landing-session-arrive">
              <span className={`sev-pill sev-${severity}`}>{word}</span>{" "}
              <span className="landing-session-title">{title}</span> <code>{ruleId}</code>
            </li>
          ))}
        </ul>
        <div className="landing-session-fix landing-session-arrive">
          <p className="landing-session-cause">{EXAMPLE_SESSION.cause}</p>
          <p className="landing-session-pr">
            <TickMark />
            <span>{EXAMPLE_SESSION.fix}</span>
          </p>
        </div>
      </div>
    </>
  );
}

/** The hero's card, its moment and its Play again button. */
export function LandingSession() {
  const card = useRef<HTMLElement>(null);
  const [moment, setMoment] = useState<Moment>("waiting");
  // Each Play again remounts the card's contents, which starts their CSS animations over.
  const [run, setRun] = useState(0);

  useEffect(() => {
    const element = card.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setMoment("playing");
      return;
    }
    // Once the card is well into the window, not on its first pixel at the bottom edge.
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setMoment("playing");
          observer.disconnect();
        }
      },
      { rootMargin: "0px 0px -15% 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="landing-session-wrap">
      <section
        ref={card}
        className="landing-session"
        aria-label="Example Agent session"
        data-moment={moment}
      >
        <div key={run} className="landing-session-run">
          <SessionCard />
        </div>
      </section>
      <button
        type="button"
        className="landing-replay"
        onClick={() => {
          setMoment("playing");
          setRun((count) => count + 1);
        }}
      >
        Play again
      </button>
    </div>
  );
}

/** The preview card's still copy of the session card (preview-card.html). */
export function StillSession() {
  return (
    <section className="landing-session" aria-label="Example Agent session" data-moment="still">
      <SessionCard still />
    </section>
  );
}
