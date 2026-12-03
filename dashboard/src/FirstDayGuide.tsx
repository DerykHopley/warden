// An Admin's first day on Me (#945): Warden's guide, a chat in the middle of the page. Warden asks what the Admin wants
// to do, need first, and walks them through the matching module's steps, with that module's checklist beside the chat.
// Answers are big tiles; nothing is typed yet. The script and the one reducer are first-day-guide.ts's: this view only
// renders the messages and choices, and hands each new place to Me, which saves it.
import type { FirstDayBody, GuidePlace } from "@warden/contracts";
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { firstDaySteps, type TeamStart } from "./first-day.ts";
import {
  atStart,
  guide,
  moduleName,
  resumeGuide,
  stepsOf,
  turnAt,
  type GuideChoice,
  type GuideEvent,
  type GuideMessage,
  type GuideState,
  type GuideTurn,
} from "./first-day-guide.ts";
import { TIER_WORDS } from "./privacy-tier.ts";

export function FirstDayGuide({
  firstDay,
  start,
  headingRef,
  busy,
  line,
  placeLine,
  onHide,
  onPlace,
}: {
  firstDay: FirstDayBody;
  start: TeamStart;
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** Hide this is sending. */
  busy: boolean;
  /** A refused hide, under Hide this. */
  line: string | null;
  /** A place that couldn't be saved, under the answers. */
  placeLine: string | null;
  onHide: () => void;
  /** Every new place, to save. */
  onPlace: (place: GuidePlace) => void;
}) {
  const id = useId();
  // The saved place is read once, as the guide opens: from then on the guide is where the Admin's answers take it.
  const [state, setState] = useState<GuideState>(() => resumeGuide(firstDay.guidePlace));
  const turn = turnAt(state.place, start);

  const logRef = useRef<HTMLOListElement>(null);
  const answersRef = useRef<HTMLDivElement>(null);
  const answered = useRef(false);
  // The newest message stays in view, without smooth scroll; after an answer, focus goes to the new answers, as the
  // tile pressed is gone.
  useEffect(() => {
    const log = logRef.current;
    if (log !== null) log.scrollTop = log.scrollHeight;
    if (!answered.current) return;
    answered.current = false;
    answersRef.current?.querySelector<HTMLElement>("a, button")?.focus();
  }, [state]);

  function send(event: GuideEvent) {
    const next = guide(state, event, start);
    if (next === state) return;
    answered.current = true;
    setState(next);
    onPlace(next.place);
  }

  const choose = (choice: GuideChoice) => {
    if (choice.kind === "hide") onHide();
    else send({ type: "answer", id: choice.id });
  };

  return (
    <section className="card first-day guide" aria-labelledby={`${id}-heading`}>
      <div className="guide-head">
        {/* Focusable from code only: Show your first day again brings focus back here. */}
        <h2 id={`${id}-heading`} ref={headingRef} tabIndex={-1}>
          Your first day
        </h2>
        {!atStart(state.place) && (
          <button
            type="button"
            className="text-button"
            onClick={() => send({ type: "start-over" })}
          >
            Start over
          </button>
        )}
        {/* Busy, not disabled: a disabled button drops focus, and a screen reader loses its place. */}
        <button
          type="button"
          className="secondary"
          aria-busy={busy || undefined}
          aria-disabled={busy || undefined}
          onClick={onHide}
        >
          Hide this
        </button>
      </div>
      {line !== null && (
        <p className="notice me-line" role="alert">
          {line}
        </p>
      )}
      <div className={`guide-grid${turn.checklist ? " has-checklist" : ""}`}>
        <div className="guide-chat">
          <ol className="chat-messages guide-log" ref={logRef} aria-label="Conversation">
            {[...state.log, ...turn.says].map((message, index) => (
              <Message key={index} message={message} />
            ))}
          </ol>
          <div className="guide-answers">
            <div className="guide-tiles" role="group" aria-label="Your answer" ref={answersRef}>
              {turn.choices.map((choice) => (
                <Choice key={choice.id} choice={choice} onChoose={choose} busy={busy} />
              ))}
            </div>
            {turn.besides.length > 0 && (
              <div className="guide-besides" role="group" aria-label="Or">
                <span className="muted" aria-hidden="true">
                  Or:
                </span>
                {turn.besides.map((choice) => (
                  <button
                    key={choice.id}
                    type="button"
                    className="text-button"
                    onClick={() => choose(choice)}
                  >
                    {choice.label}
                  </button>
                ))}
              </div>
            )}
            {placeLine !== null && (
              <p className="notice me-line" role="alert">
                {placeLine}
              </p>
            )}
          </div>
        </div>
        {turn.checklist && <Checklist checklist={turn.checklist} start={start} />}
      </div>
      <Collects firstDay={firstDay} />
    </section>
  );
}

/** One message: Warden's on the left, the Admin's answer on the right; the tour's lists its pages. */
function Message({ message }: { message: GuideMessage }) {
  return (
    <li className={`chat-message from-${message.from}`}>
      {message.text}
      {message.pages && (
        <ul className="guide-tour">
          {message.pages.map((page) => (
            <li key={page.href}>
              <a href={page.href}>{page.name}</a>: {page.words}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** An answer as a tile: a link opens its page and leaves the guide where it is. */
function Choice(props: {
  choice: GuideChoice;
  onChoose: (choice: GuideChoice) => void;
  busy: boolean;
}) {
  const { choice, busy } = props;
  if (choice.kind === "link") {
    return (
      <a className="guide-tile" href={choice.href}>
        {choice.label} <span aria-hidden="true">→</span>
      </a>
    );
  }
  return (
    <button
      type="button"
      className="guide-tile"
      aria-busy={(choice.kind === "hide" && busy) || undefined}
      aria-disabled={(choice.kind === "hide" && busy) || undefined}
      onClick={() => props.onChoose(choice)}
    >
      {choice.label}
    </button>
  );
}

/** The module the guide is on: each step a link, Done from the Team's data, the guide's step current; then the invite. */
function Checklist({
  checklist,
  start,
}: {
  checklist: NonNullable<GuideTurn["checklist"]>;
  start: TeamStart;
}) {
  const id = useId();
  const steps = stepsOf(checklist.module, start);
  const { invite } = firstDaySteps(start);
  const name = moduleName(checklist.module);
  const done = steps.filter((step) => step.done).length;
  return (
    <aside className="guide-checklist" aria-label={`${name} steps`}>
      <h3 id={`${id}-heading`}>
        {name}{" "}
        <span className="muted">
          {done} of {steps.length} done
        </span>
      </h3>
      <ol className="guide-steps">
        {[...steps, invite].map((step, index) => (
          <li
            key={step.id}
            aria-current={step.id === checklist.current ? "step" : undefined}
            className={step.id === invite.id ? "guide-invite" : undefined}
          >
            {/* The mark is drawn from data-mark in CSS, so it adds no words to the step's text. */}
            <span
              className={`guide-mark${step.done ? " is-done" : ""}`}
              data-mark={step.done ? "✓" : step.id === invite.id ? "+" : String(index + 1)}
              aria-hidden="true"
            />
            <span>
              <a href={step.href}>{step.words}</a>
              {step.optional && " (optional)"}
              {step.done && (
                <>
                  {" "}
                  <span className="step-done">Done</span>
                </>
              )}
            </span>
          </li>
        ))}
      </ol>
    </aside>
  );
}

/** What Warden collects about the Admin, folded under the guide: an Admin's first day has no link step (#945). */
function Collects({ firstDay }: { firstDay: FirstDayBody }) {
  const id = useId();
  return (
    <details className="guide-collects">
      <summary id={`${id}-summary`}>What Warden collects about you</summary>
      <ul className="first-day-lines" aria-labelledby={`${id}-summary`}>
        <li>
          When the agent hook is on, it sends what your coding agent does, at your Team's Privacy
          tier: {TIER_WORDS[firstDay.privacyTier]}
        </li>
        <li>Warden redacts what arrives, whatever the tier.</li>
        <li>
          A flag on a session means your agent's setup didn't cover something, not that you did
          wrong.
        </li>
      </ul>
    </details>
  );
}
