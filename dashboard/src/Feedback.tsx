// Feedback (#1712). `FeedbackButton` is the Feedback button in the window's bottom-right dock on every signed-in page,
// beside the Ask Warden button where that shows and in its place where it doesn't (the Name your Team page): it opens a
// form above itself whose Send stores the text, the page it's on and the tick box, and says it was sent.
// `FeedbackPage`, at `/feedback`, lists every piece to an Operator, newest first, each with Delete behind a confirm;
// anyone else gets the API's 404, and the page hands the address back to the shell, which shows what it shows for an
// address Warden doesn't have.
import { FEEDBACK_PAGE_MAX, FEEDBACK_TEXT_MAX, type FeedbackItem } from "@warden/contracts";
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type FormEvent,
  type Ref,
} from "react";
import { NOT_ANSWERING, tryAgainIn, type GetToken } from "./api.ts";
import { dayAndTimeWords } from "./date-words.ts";
import { deleteFeedback, listFeedback, sendFeedback } from "./feedback.ts";
import { onEscape, useFormFocus } from "./form-focus.ts";
import { CallRefused, useWardenCall } from "./warden-call.tsx";

/** The Feedback page's path: not a header page link; an Operator opens it by its address. */
export const FEEDBACK_PATH = "/feedback";

/** The line over the Feedback button once a piece is stored. */
export const FEEDBACK_SENT = "Sent. Thank you for your Feedback.";

/** How long the sent line stays whatever the person presses, so a screen reader speaks it first. */
const SENT_HOLD_MS = 5_000;

/** An unticked piece's email, on the Feedback page. */
export const NOT_SHARED = "not shared";

/** A ticked piece's email when Clerk couldn't be read for it, or no longer holds its sender. */
export const EMAIL_UNREAD = "shared, but Clerk couldn't give it just now";

/** The sender of a piece whose sender deleted their account (#1725): the piece stays, linked to no one. */
export const DELETED_ACCOUNT = "deleted account";

/** The page the Feedback form sends: the address bar's path alone, never its query or fragment. */
const sentFrom = () => location.pathname.slice(0, FEEDBACK_PAGE_MAX);

type Props = { getToken: GetToken; onSessionEnded: () => void };

/** Opens the Feedback form from elsewhere in the page, as pressing Feedback does when it's shut. */
export type FeedbackOpener = { open: () => void };

export function FeedbackButton({
  getToken,
  onSessionEnded,
  ref,
}: Props & {
  /** Ask Warden's Feedback button, after an answer at the Total spending limit (#1710), opens this same form. */
  ref?: Ref<FeedbackOpener>;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [contactOk, setContactOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [sentLine, setSentLine] = useState<string | null>(null);
  // State lags a render behind a quick second press; the ref doesn't, so a double click sends one piece.
  const sending = useRef(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const formId = useId();
  // Focus moves once the render that opens or closes the form lands: to the text box, or back to the button.
  const focusNext = useRef<"text" | "button" | null>(null);
  useEffect(() => {
    const target = focusNext.current;
    focusNext.current = null;
    if (target === "text") textRef.current?.focus();
    if (target === "button") buttonRef.current?.focus();
  });
  // The sent line floats over the page's corner: a click or key, anywhere, takes it away, but not in its first
  // SENT_HOLD_MS. A screen reader speaks a polite line once the person pauses, and a line already gone at their next key
  // (a Tab on from Feedback, or the screen reader's own) was never spoken. Its live region stays in the page, empty, so
  // a screen reader hears the next one.
  useEffect(() => {
    if (sentLine === null) return;
    const clear = () => setSentLine(null);
    const listen = setTimeout(() => {
      document.addEventListener("pointerdown", clear, true);
      document.addEventListener("keydown", clear, true);
    }, SENT_HOLD_MS);
    return () => {
      clearTimeout(listen);
      document.removeEventListener("pointerdown", clear, true);
      document.removeEventListener("keydown", clear, true);
    };
  }, [sentLine]);

  const close = useCallback(() => {
    setOpen(false);
    setRefusal(null);
    focusNext.current = "button";
  }, []);

  const show = useCallback(() => {
    setOpen(true);
    setSentLine(null);
    focusNext.current = "text";
  }, []);
  // Opens the form, or with it open already, moves focus into its text box.
  useImperativeHandle(
    ref,
    () => ({ open: () => (textRef.current === null ? show() : textRef.current.focus()) }),
    [show],
  );

  function toggle() {
    if (open) return close();
    show();
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setRefusal(null);
    const result = await sendFeedback(getToken, { text, page: sentFrom(), contactOk });
    sending.current = false;
    setBusy(false);
    switch (result.kind) {
      case "sent":
        setText("");
        setContactOk(false);
        setSentLine(FEEDBACK_SENT);
        close();
        return;
      case "session-ended":
        onSessionEnded();
        return;
      case "too-many-attempts":
        setRefusal(tryAgainIn(result.retryAfter));
        return;
      case "not-answering":
        setRefusal(NOT_ANSWERING);
        return;
      case "refused":
        setRefusal(result.words);
    }
  }

  // The button first, then what it opens: Tab goes from the button into the form, and from the form's last button on to
  // the Ask Warden button beside it. The form and the sent line float above the dock (styles.css, `.feedback-form`).
  return (
    <>
      <button
        type="button"
        className="secondary feedback-button"
        ref={buttonRef}
        aria-expanded={open}
        aria-controls={open ? formId : undefined}
        onClick={toggle}
      >
        Feedback
      </button>
      {/* In the page from the start, empty until a send is stored, so a screen reader reads it when it comes. A polite
          live region, as a status is, but with no status role: the button sits beside every page, and a page's own
          status line (an invitation's sent line, Setup's) stays its only one. */}
      <p className="feedback-sent" aria-live="polite" aria-atomic="true">
        {sentLine}
      </p>
      {open && (
        <form
          id={formId}
          className="feedback-form"
          aria-label="Send Feedback"
          onSubmit={(event) => void send(event)}
          onKeyDown={(event) => onEscape(event, close)}
        >
          <label className="field">
            <span className="field-label">Your Feedback</span>
            <textarea
              ref={textRef}
              required
              rows={4}
              maxLength={FEEDBACK_TEXT_MAX}
              value={text}
              aria-describedby={`${formId}-hint`}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <p id={`${formId}-hint`} className="field-hint">
            Up to 2,000 characters. Warden keeps what you write, this page's address and the time,
            and nothing from your Team.
          </p>
          <label className="check">
            <input
              type="checkbox"
              checked={contactOk}
              onChange={(event) => setContactOk(event.target.checked)}
            />
            You can contact me about this
          </label>
          <div className="form-actions">
            {/* Busy, not disabled: a disabled button drops focus, and a screen reader loses its place. */}
            <button
              type="submit"
              className="primary"
              aria-busy={busy || undefined}
              aria-disabled={busy || undefined}
            >
              Send
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={close}>
              Cancel
            </button>
          </div>
          <p className="row-message feedback-line" role="alert">
            {refusal}
          </p>
        </form>
      )}
    </>
  );
}

/** Delete's confirm on one piece: whether its call runs, and its refusal line. */
type Confirm = { id: string; busy: boolean; refusal: string | null };

export function FeedbackPage({
  getToken,
  onSessionEnded,
  onNotFound,
}: Props & {
  /** The server answered 404: the person isn't an Operator, and the shell shows what an unknown address shows. */
  onNotFound: () => void;
}) {
  const list = useCallback(
    (signal: AbortSignal) => listFeedback(() => getToken(), signal),
    [getToken],
  );
  const call = useWardenCall(list, onSessionEnded);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const { focusOn } = useFormFocus();
  const notFound = call.result !== "loading" && call.result.kind === "not-found";
  useEffect(() => {
    if (notFound) onNotFound();
  }, [notFound, onNotFound]);

  // Nothing while it reads, and nothing on a 404: no line names Feedback to someone the page doesn't exist for.
  if (call.result === "loading") return null;
  const { result } = call;
  if (result.kind === "not-found") return null;
  if (result.kind !== "listed") {
    return (
      <CallRefused
        result={result}
        onRetry={call.retry}
        retryable={{ failed: "The Feedback couldn't be read." }}
      />
    );
  }
  const { feedback } = result;

  function ask(id: string) {
    setConfirm({ id, busy: false, refusal: null });
    focusOn("confirm-cancel");
  }

  function cancel(id: string) {
    setConfirm(null);
    focusOn(`delete-${id}`);
  }

  async function remove(id: string) {
    if (confirm?.busy) return;
    setConfirm({ id, busy: true, refusal: null });
    const answer = await deleteFeedback(getToken, id);
    switch (answer.kind) {
      case "deleted": {
        const next = feedback.findIndex((item) => item.id === id) + 1;
        call.setResult((old) =>
          old !== "loading" && old.kind === "listed"
            ? { kind: "listed", feedback: old.feedback.filter((item) => item.id !== id) }
            : old,
        );
        setConfirm(null);
        focusOn([`delete-${feedback[next]?.id ?? ""}`, "feedback-heading"]);
        return;
      }
      case "session-ended":
        onSessionEnded();
        return;
      case "too-many-attempts":
        setConfirm({ id, busy: false, refusal: tryAgainIn(answer.retryAfter) });
        return;
      case "not-answering":
        setConfirm({ id, busy: false, refusal: NOT_ANSWERING });
        return;
      case "refused":
        setConfirm({ id, busy: false, refusal: answer.words });
    }
  }

  return (
    <>
      <h1 tabIndex={-1} data-focus="feedback-heading">
        Feedback
      </h1>
      <p className="muted">
        Every piece anyone has sent, newest first. Only the Operators see this page. A piece stays
        until it's deleted.
      </p>
      {feedback.length === 0 ? (
        <p className="muted">No Feedback yet.</p>
      ) : (
        <div className="feedback-list">
          {feedback.map((item) => (
            <FeedbackPiece
              key={item.id}
              item={item}
              confirm={confirm?.id === item.id ? confirm : null}
              onAsk={() => ask(item.id)}
              onConfirm={() => void remove(item.id)}
              onCancel={() => cancel(item.id)}
            />
          ))}
        </div>
      )}
    </>
  );
}

/** A ticked piece's email as a link to write to, or why it doesn't show. */
function EmailWords({ item }: { item: FeedbackItem }) {
  if (item.deletedAccount) return <>{DELETED_ACCOUNT}</>;
  if (!item.contactOk) return <>{NOT_SHARED}</>;
  if (item.email === null) return <>{EMAIL_UNREAD}</>;
  return <a href={`mailto:${item.email}`}>{item.email}</a>;
}

function FeedbackPiece({
  item,
  confirm,
  onAsk,
  onConfirm,
  onCancel,
}: {
  item: FeedbackItem;
  confirm: Confirm | null;
  onAsk: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const questionId = `feedback-delete-${item.id}`;
  return (
    <article className="feedback-piece">
      <p className="feedback-text">{item.text}</p>
      <dl className="feedback-facts">
        <div>
          <dt>Page</dt>
          <dd>{item.page}</dd>
        </div>
        <div>
          <dt>Sent</dt>
          <dd>
            <time dateTime={item.sentAt}>{dayAndTimeWords(item.sentAt)}</time>
          </dd>
        </div>
        <div>
          <dt>Email</dt>
          <dd>
            <EmailWords item={item} />
          </dd>
        </div>
      </dl>
      {confirm === null ? (
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            data-focus={`delete-${item.id}`}
            onClick={onAsk}
          >
            Delete
          </button>
        </div>
      ) : (
        // Delete's confirm, as a Product's: focus opens on Cancel, Esc cancels, and Delete stays focusable while busy.
        <div
          className="delete-confirm"
          role="group"
          aria-labelledby={questionId}
          onKeyDown={(event) => onEscape(event, () => !confirm.busy && onCancel())}
        >
          <p id={questionId} className="delete-question">
            Delete this Feedback for good?
          </p>
          {confirm.refusal !== null && (
            <p className="card-line refused" role="alert">
              {confirm.refusal}
            </p>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="primary"
              aria-disabled={confirm.busy ? "true" : undefined}
              aria-busy={confirm.busy ? "true" : undefined}
              onClick={onConfirm}
            >
              Delete
            </button>
            <button
              type="button"
              className="secondary"
              data-focus="confirm-cancel"
              disabled={confirm.busy}
              onClick={onCancel}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </article>
  );
}
