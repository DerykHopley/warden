// What the forms here share for the keyboard: Esc to cancel one, where focus goes once the next render lands (an opener,
// a field, a saved entry's name), and a save's Enter handing focus to Save and back to its field on a refusal (#695).
import {
  useCallback,
  useLayoutEffect,
  useRef,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";

/**
 * For a keydown handler: runs `cancel` on Esc, unless a control inside took the key first or an input method is
 * composing. It marks the key handled, so a floating panel's Esc, which listens on the document, leaves the panel open.
 * Called from the handler (`onKeyDown={(event) => onEscape(event, cancel)}`), never while rendering.
 */
export function onEscape(event: KeyboardEvent, cancel: () => void): void {
  if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
  event.preventDefault();
  cancel();
}

/** What takes focus once the next render lands: a `data-focus` key, or several, the first that's there taking it. */
export type FocusKey = string | readonly string[];

/**
 * A list's form focus, as Products and Setup's Laptop profiles move it.
 *
 * `focusOn`: what takes focus once the next render lands, by its `data-focus`, in `scope` (the whole page when none
 * is given). Given several, the first that's there and enabled then. A layout effect, so focus moves in the commit that
 * shows the new state: a save's answer lands after an await, and React runs a plain effect for it a task later, leaving
 * focus on the page body between (#772).
 *
 * `handToSave`, called as a save is submitted: Enter in a field submits, and that field waits, disabled, while the save
 * runs, so a browser would drop its focus to <body>; focus goes to Save instead, busy but focusable, as a press on Save
 * leaves it (#695). It answers the call to make on a refusal, which hands focus back to the field once the refusal
 * shows, so the person goes on typing where they were; focus they moved off Save since stays where they put it. A
 * layout effect too, so the field takes focus in the commit that shows the refusal (#758).
 */
export function useFormFocus(scope?: RefObject<HTMLElement | null>) {
  const focusNext = useRef<FocusKey | null>(null);
  const focusOn = useCallback((target: FocusKey) => {
    focusNext.current = target;
  }, []);
  useLayoutEffect(() => {
    const target = focusNext.current;
    if (target === null) return;
    focusNext.current = null;
    const root = scope === undefined ? document : scope.current;
    const candidates = [...(root?.querySelectorAll<HTMLElement>("[data-focus]") ?? [])];
    for (const wanted of typeof target === "string" ? [target] : target) {
      const element = candidates.find(
        (candidate) => candidate.dataset.focus === wanted && !candidate.matches(":disabled"),
      );
      if (element !== undefined) return element.focus();
    }
  });

  const refocusField = useRef<{ field: HTMLElement; submit: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    const back = refocusField.current;
    if (back === null) return;
    refocusField.current = null;
    if (document.activeElement === back.submit && back.field.isConnected) back.field.focus();
  });

  const handToSave = useCallback((event: FormEvent): (() => void) => {
    const formElement = event.currentTarget;
    const submit = formElement.querySelector<HTMLButtonElement>('button[type="submit"]');
    const typedIn = document.activeElement;
    if (
      submit === null ||
      !(typedIn instanceof HTMLElement) ||
      !formElement.contains(typedIn) ||
      typedIn === submit
    ) {
      return () => {};
    }
    submit.focus();
    return () => {
      refocusField.current = { field: typedIn, submit };
    };
  }, []);

  return { focusOn, handToSave };
}
