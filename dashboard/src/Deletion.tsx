// Deleting a Team and deleting an account (#1725). Setup's last section, for an Admin only, deletes the Team after its
// name is typed; the shell then shows "Team deleted" in place of the page, with what's left to do outside Warden. Me's
// last section deletes the person's own account after DELETE_ACCOUNT_PHRASE is typed, then the shell signs them out to
// the signed-out overview, which says what's left to do on each laptop. Both delete at once: there's no undo.
import { useOrganization } from "@clerk/react";
import { DELETE_ACCOUNT_PHRASE, type DeletedTeamBody } from "@warden/contracts";
import { useId, useState, type ReactNode } from "react";
import { NOT_ANSWERING, sentence, tryAgainIn, type GetToken } from "./api.ts";
import type { PageProps } from "./App.tsx";
import {
  deleteAccount,
  deleteTeam,
  forgetTeamDeleted,
  keepTeamDeleted,
  type DeleteAccountResult,
  type DeleteTeamResult,
} from "./deletion.ts";
import { UninstallCommand } from "./FinishUp.tsx";
import { onEscape, useFormFocus } from "./form-focus.ts";
import { goTo } from "./navigate.ts";

/** A 403's line: the person's Role changed since /api/me answered, and the shell asks it again. */
export const ONLY_ADMIN_DELETES = "Only an Admin deletes the Team.";

/** Setup's Delete Team section's anchor. */
export const DELETE_TEAM_ANCHOR = "setup-delete-team";

/** An open confirm: what's typed, whether its delete is under way, and the line saying why the last one was refused. */
type Confirm = { typed: string; busy: boolean; refusal: string | null };

/** The refusal line for an answer every call shares, or null for the person to be signed out. */
function sharedRefusal(
  result: Exclude<DeleteTeamResult | DeleteAccountResult, { kind: "deleted" | "forbidden" }>,
): string | null {
  switch (result.kind) {
    case "session-ended":
      return null;
    case "too-many-attempts":
      return tryAgainIn(result.retryAfter);
    case "not-answering":
      return NOT_ANSWERING;
    case "refused":
      return result.words;
  }
}

/**
 * A delete's confirm, as a Product's (docs/design.md, Delete confirm) with a field to type into: the question, the
 * field, the refusal line, then the delete and Cancel. Focus opens on Cancel, Esc cancels, Enter in the field deletes,
 * and the delete stays focusable while busy.
 */
function TypedConfirm({
  question,
  fieldLabel,
  action,
  confirm,
  cancelKey,
  onType,
  onConfirm,
  onCancel,
}: {
  question: ReactNode;
  fieldLabel: ReactNode;
  action: string;
  confirm: Confirm;
  cancelKey: string;
  onType: (typed: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const questionId = useId();
  return (
    <form
      className="delete-confirm typed-delete-confirm"
      role="group"
      aria-labelledby={questionId}
      onKeyDown={(event) => onEscape(event, () => !confirm.busy && onCancel())}
      onSubmit={(event) => {
        event.preventDefault();
        onConfirm();
      }}
    >
      <p id={questionId} className="delete-question">
        {question}
      </p>
      <label className="field">
        <span className="field-label">{fieldLabel}</span>
        <input
          type="text"
          autoComplete="off"
          spellCheck={false}
          value={confirm.typed}
          readOnly={confirm.busy}
          onChange={(event) => onType(event.target.value)}
        />
      </label>
      {confirm.refusal !== null && (
        <p className="card-line refused" role="alert">
          {confirm.refusal}
        </p>
      )}
      <div className="form-actions">
        <button
          type="submit"
          className="primary"
          aria-disabled={confirm.busy ? "true" : undefined}
          aria-busy={confirm.busy ? "true" : undefined}
        >
          {action}
        </button>
        <button
          type="button"
          className="secondary"
          data-focus={cancelKey}
          disabled={confirm.busy}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Setup's Delete Team: an Admin's only; a Lead or a Member sees nothing of it. */
export function DeleteTeamSection({
  getToken,
  me,
  onSessionEnded,
  refreshMe,
}: Pick<PageProps, "getToken" | "me" | "onSessionEnded" | "refreshMe">) {
  const { organization } = useOrganization();
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const { focusOn } = useFormFocus();
  if (me.role !== "admin") return null;
  // The Team's name as Clerk holds it, only for the Team the page shows.
  const teamName = organization?.id === me.team ? organization.name : null;

  function open() {
    setConfirm({ typed: "", busy: false, refusal: null });
    focusOn("delete-team-cancel");
  }

  function cancel() {
    setConfirm(null);
    focusOn("delete-team-open");
  }

  async function remove() {
    if (confirm === null || confirm.busy) return;
    const { typed } = confirm;
    setConfirm({ typed, busy: true, refusal: null });
    const result = await deleteTeam(getToken, typed);
    if (result.kind === "deleted") {
      keepTeamDeleted(result.body);
      return;
    }
    if (result.kind === "forbidden") {
      refreshMe();
      setConfirm({ typed, busy: false, refusal: ONLY_ADMIN_DELETES });
      return;
    }
    const refusal = sharedRefusal(result);
    if (refusal === null) return onSessionEnded();
    setConfirm({ typed, busy: false, refusal });
  }

  return (
    <section className="setup-section" aria-labelledby={DELETE_TEAM_ANCHOR}>
      <h2 id={DELETE_TEAM_ANCHOR} tabIndex={-1}>
        Delete Team
      </h2>
      <p className="muted">
        Deletes the Team and everything Warden holds for it at once: its Findings, audit records,
        Agent sessions, Devices and settings, for everyone in it. There's no undo. Warden's GitHub
        apps and each laptop's Guard Local stay until you remove them; Warden lists how once the
        Team is deleted.
      </p>
      {confirm === null ? (
        <div className="form-actions">
          <button type="button" className="secondary" data-focus="delete-team-open" onClick={open}>
            Delete Team…
          </button>
        </div>
      ) : (
        <TypedConfirm
          question={
            teamName === null
              ? "Delete this Team and everything Warden holds for it?"
              : `Delete ${teamName} and everything Warden holds for it?`
          }
          fieldLabel="Type the Team's name to confirm"
          action="Delete Team"
          confirm={confirm}
          cancelKey="delete-team-cancel"
          onType={(typed) => setConfirm({ ...confirm, typed })}
          onConfirm={() => void remove()}
          onCancel={cancel}
        />
      )}
    </section>
  );
}

/**
 * What the shell shows in place of the page once the Team is deleted: the answer, then what's left to do outside
 * Warden. Done forgets it and loads Warden afresh at `/`, where the person's other Teams, or a new one, take over.
 */
export function TeamDeletedPage({ result }: { result: DeletedTeamBody }) {
  const finishId = useId();
  return (
    <>
      <h1>Team deleted</h1>
      {!result.cleanUpFinished && <p className="notice">{sentence(result.message)}</p>}
      <p className="muted">
        Everything Warden held for the Team is gone.
        {!result.cleanUpFinished && " Its name may still show in the Team switcher for a while."}
      </p>
      <h2 id={finishId} className="finish-up-heading">
        To finish
      </h2>
      <ol className="finish-up" aria-labelledby={finishId}>
        <li>
          Uninstall Warden's GitHub apps from each GitHub account or organization you installed them
          on: the read-only app, and the write app if you granted write access. Warden can't remove
          them itself.
        </li>
        <li>
          On each laptop that ran Guard Local for this Team, run:
          <UninstallCommand />
        </li>
      </ol>
      <div className="form-actions">
        <button
          type="button"
          className="primary"
          onClick={() => {
            forgetTeamDeleted();
            goTo("/");
          }}
        >
          Done
        </button>
      </div>
    </>
  );
}

/** Me's Delete my account, for anyone signed in. */
export function DeleteAccountSection({
  getToken,
  onSessionEnded,
  onDeleted,
}: {
  getToken: GetToken;
  onSessionEnded: () => void;
  /** The account is deleted: the shell signs the person out (`signOutOfDeletedAccount`). */
  onDeleted: () => void;
}) {
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const { focusOn } = useFormFocus();
  const headingId = useId();

  function open() {
    setConfirm({ typed: "", busy: false, refusal: null });
    focusOn("delete-account-cancel");
  }

  function cancel() {
    setConfirm(null);
    focusOn("delete-account-open");
  }

  async function remove() {
    if (confirm === null || confirm.busy) return;
    const { typed } = confirm;
    setConfirm({ typed, busy: true, refusal: null });
    const result = await deleteAccount(getToken, typed);
    if (result.kind === "deleted") return onDeleted();
    const refusal = sharedRefusal(result);
    if (refusal === null) return onSessionEnded();
    setConfirm({ typed, busy: false, refusal });
  }

  return (
    <section className="delete-section" aria-labelledby={headingId}>
      <h2 id={headingId}>Delete my account</h2>
      <p className="muted">
        Deletes your sign-in and takes you out of every Team, with your laptops and links. Your
        Teams keep the history you were part of, and your Feedback stays without your name. There's
        no undo. A Team's only Admin makes someone else Admin, or deletes the Team, first.
      </p>
      {confirm === null ? (
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            data-focus="delete-account-open"
            onClick={open}
          >
            Delete my account…
          </button>
        </div>
      ) : (
        <TypedConfirm
          question="Delete your account for good?"
          fieldLabel={
            <>
              Type <span className="as-typed">“{DELETE_ACCOUNT_PHRASE}”</span> to confirm
            </>
          }
          action="Delete my account"
          confirm={confirm}
          cancelKey="delete-account-cancel"
          onType={(typed) => setConfirm({ ...confirm, typed })}
          onConfirm={() => void remove()}
          onCancel={cancel}
        />
      )}
    </section>
  );
}
