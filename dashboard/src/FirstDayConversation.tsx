// An Admin's first day on Me (#945): Warden's conversation, a chat in the middle of the page. Warden asks what the Admin wants
// to do, need first, and walks them through the matching module's steps, with that module's checklist beside the chat.
// Answers are big tiles; nothing is typed yet. The script and the one reducer are first-day-conversation.ts's: this view only
// renders the messages and choices, and hands each new place to Me, which saves it.
import type { FirstDayBody, FirstDayPlace } from "@warden/contracts";
import { useEffect, useId, useRef, useState, type MouseEvent, type RefObject } from "react";
import { firstDaySteps, type TeamStart } from "./first-day.ts";
import {
  atStart,
  converse,
  moduleName,
  resumeConversation,
  stepsOf,
  turnAt,
  type FirstDayChoice,
  type ConversationEvent,
  type FirstDayMessage,
  type ConversationState,
  type FirstDayTurn,
} from "./first-day-conversation.ts";
import { goTo } from "./navigate.ts";
import { TIER_WORDS } from "./privacy-tier.ts";

export function FirstDayConversation({
  firstDay,
  start,
  headingRef,
  busy,
  line,
  placeLine,
  onHide,
  onPlace,
  onLeave,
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
  onPlace: (place: FirstDayPlace) => void;
  /** Answers once the places still saving are saved, so an answer tile's link leaves with the place kept. */
  onLeave: () => Promise<void>;
}) {
  const id = useId();
  // The saved place is read once, as the conversation opens: from then on the conversation is where the Admin's answers take it.
  const [state, setState] = useState<ConversationState>(() => resumeConversation(firstDay.place));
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

  function send(event: ConversationEvent) {
    const next = converse(state, event, start);
    if (next === state) return;
    answered.current = true;
    setState(next);
    onPlace(next.place);
  }

  const choose = (choice: FirstDayChoice) => {
    if (choice.kind === "hide") onHide();
    else send({ type: "answer", id: choice.id });
  };

  return (
    <section className="card first-day conversation" aria-labelledby={`${id}-heading`}>
      <div className="conversation-head">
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
      <div className={`conversation-grid${turn.checklist ? " has-checklist" : ""}`}>
        <div className="conversation-chat">
          <ol className="chat-messages conversation-log" ref={logRef} aria-label="Conversation">
            {[...state.log, ...turn.says].map((message, index) => (
              <Message key={index} message={message} />
            ))}
          </ol>
          <div className="conversation-answers">
            <div
              className="conversation-tiles"
              role="group"
              aria-label="Your answer"
              ref={answersRef}
            >
              {turn.choices.map((choice) => (
                <Choice
                  key={choice.id}
                  choice={choice}
                  onChoose={choose}
                  onLeave={onLeave}
                  busy={busy}
                />
              ))}
            </div>
            {turn.besides.length > 0 && (
              <div className="conversation-besides" role="group" aria-label="Or">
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

/** One message: Warden's on the left, the Admin's answer on the right; Just show me around's lists its pages. */
function Message({ message }: { message: FirstDayMessage }) {
  return (
    <li className={`chat-message from-${message.from}`}>
      {message.text}
      {message.pages && (
        <ul className="conversation-pages">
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

/**
 * An answer as a tile: a link opens its page and leaves the conversation where it is. A plain click waits for the
 * places still saving first (`onLeave`), as the page going would drop them; a new tab or window opens at once, as the
 * page stays.
 */
function Choice(props: {
  choice: FirstDayChoice;
  onChoose: (choice: FirstDayChoice) => void;
  onLeave: () => Promise<void>;
  busy: boolean;
}) {
  const { choice, busy } = props;
  if (choice.kind === "link") {
    const leave = (event: MouseEvent<HTMLAnchorElement>) => {
      const plain =
        event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
      if (event.defaultPrevented || !plain) return;
      event.preventDefault();
      void props.onLeave().then(() => goTo(choice.href));
    };
    return (
      <a className="conversation-tile" href={choice.href} onClick={leave}>
        {choice.label} <span aria-hidden="true">→</span>
      </a>
    );
  }
  return (
    <button
      type="button"
      className="conversation-tile"
      aria-busy={(choice.kind === "hide" && busy) || undefined}
      aria-disabled={(choice.kind === "hide" && busy) || undefined}
      onClick={() => props.onChoose(choice)}
    >
      {choice.label}
    </button>
  );
}

/** The module the conversation is on: each step a link, Done from the Team's data, the conversation's step current; then the invite. */
function Checklist({
  checklist,
  start,
}: {
  checklist: NonNullable<FirstDayTurn["checklist"]>;
  start: TeamStart;
}) {
  const id = useId();
  const steps = stepsOf(checklist.module, start);
  const { invite } = firstDaySteps(start);
  const name = moduleName(checklist.module);
  const done = steps.filter((step) => step.done).length;
  return (
    <aside className="conversation-checklist" aria-label={`${name} steps`}>
      <h3 id={`${id}-heading`}>
        {name}{" "}
        <span className="muted">
          {done} of {steps.length} done
        </span>
      </h3>
      <ol className="conversation-steps">
        {[...steps, invite].map((step, index) => (
          <li
            key={step.id}
            aria-current={step.id === checklist.current ? "step" : undefined}
            className={step.id === invite.id ? "conversation-invite" : undefined}
          >
            {/* The mark is drawn from data-mark in CSS, so it adds no words to the step's text. */}
            <span
              className={`conversation-mark${step.done ? " is-done" : ""}`}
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

/** What Warden collects about the Admin, folded under the conversation: an Admin's first day has no link step (#945). */
function Collects({ firstDay }: { firstDay: FirstDayBody }) {
  const id = useId();
  return (
    <details className="conversation-collects">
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
