// The parts a detail card's decision forms share (docs/design.md: Detail card's Decisions, Control detail card): the
// secondary button that opens a form, the form's frame (its refusal line, its submit and Cancel, Esc to cancel), and
// where focus goes once the card's next render lands, or once an answer takes a button away.
import { useLayoutEffect, useRef, type FormEvent, type KeyboardEvent, type ReactNode } from "react";

/**
 * A secondary button that opens its form; Cancel puts focus back on it, found by `data-opener`. It waits (disabled)
 * while any of the card's calls runs. A double click's second click (`detail` 2 or more) opens nothing: it belongs to
 * the button that was there at the first, a submit whose answer has since put this button in its place (#640). Keys
 * and assistive tech click with `detail` 0, and a person's first click is 1, so each still opens it.
 */
export function OpenerButton(props: {
  /** Its key: what `focusInCard` finds it by. */
  opener: string;
  label: string;
  waiting: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      className="secondary"
      data-opener={props.opener}
      disabled={props.waiting}
      onClick={(event) => {
        if (event.detail < 2) props.onOpen();
      }}
    >
      {props.label}
    </button>
  );
}

/**
 * A decision form's frame around its fields: the refusal line, then its submit, disabled until it's ready and busy
 * while its call runs, and Cancel. Busy is `aria-disabled`, not `disabled`, so focus stays on the submit (a browser
 * drops it from a disabled button to <body>, #491), and the form sends nothing more until it's done. Esc anywhere in it
 * cancels (focus back on its opener); with `holdWhileBusy`, Cancel waits (disabled) and Esc does nothing while the call
 * runs, so the form, and what was typed, stays for its answer.
 */
export function DecisionForm(props: {
  name: string;
  submitLabel: string;
  ready: boolean;
  busy: boolean;
  holdWhileBusy?: boolean;
  refusal: string | null;
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const held = props.busy && props.holdWhileBusy === true;
  // Marked handled, so a floating panel's Esc, which listens on the document, leaves the panel open.
  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!held) props.onCancel();
  }
  function onSubmit(event: FormEvent) {
    if (!props.busy) return props.onSubmit(event);
    event.preventDefault();
  }
  return (
    // noValidate: the form's own refusal line says what's wrong, never the browser's bubble (a Reopens on day under
    // its `min`, say). `min` stays, so the picker greys out the days before it.
    <form
      className="decision-form"
      aria-label={props.name}
      noValidate
      onSubmit={onSubmit}
      onKeyDown={onKeyDown}
    >
      {props.children}
      {props.refusal !== null && (
        <p className="card-line refused" role="alert">
          {props.refusal}
        </p>
      )}
      <div className="form-actions">
        <button
          type="submit"
          className="primary"
          disabled={!props.ready && !props.busy}
          aria-disabled={props.busy ? "true" : undefined}
          aria-busy={props.busy ? "true" : undefined}
        >
          {props.submitLabel}
        </button>
        <button type="button" className="secondary" disabled={held} onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * What takes focus once a card's next render lands: its line ("line"), the open form's first field ("field"), or the
 * opener with that key.
 */
export type FocusTarget = "line" | "field" | (string & {});

/**
 * Whether focus is still free for the next render to move: on nothing, fallen to <body> (the button or form that held
 * it went), or, when `within` is given, still in it. Pass `null` when focus inside the card or section must stay where
 * it is. Focus the person moved anywhere else, the chat input say, stays there (#590, #656).
 */
export function focusIsFree(within: HTMLElement | null): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || within?.contains(active) === true;
}

/**
 * A button an answer takes away, whose focus then goes to the line in its place rather than drop to <body>: Setup's
 * Scan now and Catalogue switch when a 403 lowers the Role (#740), and Judge's model's Use OpenRouter when the setting
 * reads OpenRouter (#695). `noteHeld`, as that answer comes, notes whether the button holds focus; once the button is
 * gone (`shown` false), focus goes to `lineRef` only if it did, and only while focus is free: focus the person moved
 * elsewhere stays there, and a click that never focused the button (Safari's) moves nothing. `forget` drops an earlier
 * note the button outlived. A layout effect, so focus moves in the commit that removes the button, with no moment on
 * <body> between.
 */
export function useFocusLineWhenButtonGoes(shown: boolean) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const lineRef = useRef<HTMLParagraphElement>(null);
  const held = useRef(false);
  const noteHeld = () => {
    held.current = buttonRef.current !== null && document.activeElement === buttonRef.current;
  };
  const forget = () => {
    held.current = false;
  };
  useLayoutEffect(() => {
    if (shown || !held.current) return;
    held.current = false;
    if (focusIsFree(null)) lineRef.current?.focus();
  }, [shown]);
  return { buttonRef, lineRef, noteHeld, forget };
}

/** Focuses `target` in `card`; `line` finds the card's own line. Nothing found, nothing moves. */
export function focusInCard(
  card: HTMLElement,
  target: FocusTarget,
  line: (card: HTMLElement) => HTMLElement | null,
): void {
  const element =
    target === "line"
      ? line(card)
      : target === "field"
        ? card.querySelector<HTMLElement>(".decision-form input, .decision-form textarea")
        : // Matched by value, not an attribute selector, so a key holding any id needs no escaping.
          [...card.querySelectorAll<HTMLElement>("[data-opener]")].find(
            (el) => el.dataset.opener === target,
          );
  element?.focus();
}
