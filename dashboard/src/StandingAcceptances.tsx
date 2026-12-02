// A Laptop profile's Standing acceptances on Setup (Guard Local spec #562, story 3; #842): the list in each profile's
// card, and the form an Admin sets one with. The words for the two Device Rules and the two kinds of Device live here,
// as the dashboard has no others. The section owns the state: which form is open, the send and its refusals.
import {
  DeviceKind,
  StandingAcceptanceRule,
  type StandingAcceptance,
  type StandingAcceptanceSetBody,
} from "@warden/contracts";
import { useId, type FormEvent } from "react";
import { dayWords } from "./date-words.ts";
import { dateInputValue, earliestUntil, startOfDay } from "./decisions.ts";
import { onEscape } from "./form-focus.ts";

export const SET_ACCEPTANCE = "Set a Standing acceptance";

/** The two Device Rules a Standing acceptance may accept, in words (the server's titles are a Finding's). */
const RULE_WORDS: Record<StandingAcceptanceRule, string> = {
  "guard/device-login-outside-org": "Signed in to an org outside the allowed orgs",
  "guard/device-hash-mismatch": "Guard Local, SafeAgents or plugin isn't an accepted release",
};
const KIND_WORDS: Record<DeviceKind, string> = {
  company: "Company devices",
  personal: "Personal devices",
};
/** The contract's order, outside-org first and Company first: the list's sort and the selects' options. */
const RULES = StandingAcceptanceRule.options;
const KINDS = DeviceKind.options;

/** What takes focus after a set: the entry for its profile, Rule and kind, which a later set replaces. */
export const acceptanceFocus = (acceptance: StandingAcceptance) =>
  `acceptance:${acceptance.laptopProfileId}:${acceptance.ruleId}:${acceptance.deviceKind}`;

/** `listed` with `set` in it, in place of the entry for its profile, Rule and kind. */
export const withAcceptance = (listed: StandingAcceptance[], set: StandingAcceptance) => [
  ...listed.filter((shown) => acceptanceFocus(shown) !== acceptanceFocus(set)),
  set,
];

/**
 * The latest review day a person may pick: a year from `now`'s day, in their own time zone. A day next year's month
 * lacks (Feb 29) becomes that month's last day, never the next month's first, which is past the server's year.
 */
export function latestReviewDay(now = new Date()): string {
  const year = now.getFullYear() + 1;
  const month = now.getMonth();
  // Day 0 of the month after is this month's last day.
  const lastDay = new Date(year, month + 1, 0).getDate();
  return dateInputValue(new Date(year, month, Math.min(now.getDate(), lastDay)));
}

/** Whether `reviewAt` has passed, so its Findings have reopened. */
const reviewPassed = (reviewAt: string, now = Date.now()) => Date.parse(reviewAt) <= now;

/** What the form holds as typed: the review day as the date field holds it, empty until one is picked. */
export type AcceptanceDraft = {
  ruleId: StandingAcceptanceRule;
  deviceKind: DeviceKind;
  reason: string;
  day: string;
};

export const EMPTY_ACCEPTANCE: AcceptanceDraft = {
  ruleId: "guard/device-login-outside-org",
  deviceKind: "company",
  reason: "",
  day: "",
};

/** Whether Set may send: a reason with text, and a day picked. */
export const acceptanceReady = (draft: AcceptanceDraft) =>
  draft.reason.trim() !== "" && draft.day !== "";

/** The set's body: the reason trimmed, and the review at the start of the picked day in the person's time zone. */
export const acceptanceBody = (draft: AcceptanceDraft): StandingAcceptanceSetBody => ({
  ruleId: draft.ruleId,
  deviceKind: draft.deviceKind,
  reason: draft.reason.trim(),
  reviewAt: startOfDay(draft.day),
});

/** A profile's Standing acceptances under their heading, by Rule then kind, or the line that says it has none. */
export function StandingAcceptanceList({ acceptances }: { acceptances: StandingAcceptance[] }) {
  const headingId = useId();
  const sorted = acceptances.toSorted(
    (a, b) =>
      RULES.indexOf(a.ruleId) - RULES.indexOf(b.ruleId) ||
      KINDS.indexOf(a.deviceKind) - KINDS.indexOf(b.deviceKind),
  );
  return (
    <>
      <h4 id={headingId} className="standing-acceptances-head">
        Standing acceptances
      </h4>
      {sorted.length === 0 ? (
        <p className="muted">None. Every Device Finding under this profile opens as Open.</p>
      ) : (
        <ul className="standing-acceptance-list" aria-labelledby={headingId}>
          {sorted.map((acceptance) => (
            // Focus lands here after a set, so it takes focus from script only.
            <li
              key={acceptance.id}
              className="standing-acceptance"
              tabIndex={-1}
              data-focus={acceptanceFocus(acceptance)}
            >
              <p className="standing-acceptance-rule">{RULE_WORDS[acceptance.ruleId]}</p>
              <p>{KIND_WORDS[acceptance.deviceKind]}</p>
              <p className="standing-acceptance-reason">{acceptance.reason}</p>
              <ReviewLine reviewAt={acceptance.reviewAt} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function ReviewLine({ reviewAt }: { reviewAt: string }) {
  const day = <time dateTime={reviewAt}>{dayWords(reviewAt)}</time>;
  return reviewPassed(reviewAt) ? (
    <p className="muted">Review date passed on {day}: its Findings have reopened.</p>
  ) : (
    <p>Review on {day}</p>
  );
}

export function StandingAcceptanceForm(props: {
  profileName: string;
  draft: AcceptanceDraft;
  onDraft: (draft: AcceptanceDraft) => void;
  refusal: string | null;
  busy: boolean;
  /** The list is being read again: Set waits, busy, while the fields and Cancel stay open. */
  waiting: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
}) {
  const { draft, busy } = props;
  const setBusy = busy || props.waiting;
  const set = (change: Partial<AcceptanceDraft>) => props.onDraft({ ...draft, ...change });
  const noteId = useId();
  return (
    // noValidate: a day the browser lets through outside the field's bounds goes to the server, whose 400 names it.
    // Esc anywhere in the form cancels it (focus back on its opener); not while it sends.
    <form
      className="laptop-profile-form standing-acceptance-form"
      aria-label={`${SET_ACCEPTANCE} in ${props.profileName}`}
      aria-describedby={noteId}
      noValidate
      onSubmit={props.onSubmit}
      onKeyDown={(event) =>
        onEscape(event, () => {
          if (!busy) props.onCancel();
        })
      }
    >
      {/* While a set runs, every control waits, so nothing typed then is lost or sent half-way. */}
      <fieldset className="laptop-profile-form-fields" disabled={busy}>
        <label className="field">
          <span className="field-label">Rule</span>
          <select
            data-focus="acceptance-rule"
            value={draft.ruleId}
            onChange={(event) => set({ ruleId: event.target.value as StandingAcceptanceRule })}
          >
            {RULES.map((rule) => (
              <option key={rule} value={rule}>
                {RULE_WORDS[rule]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field-label">Devices</span>
          <select
            value={draft.deviceKind}
            onChange={(event) => set({ deviceKind: event.target.value as DeviceKind })}
          >
            {KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {KIND_WORDS[kind]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field-label">Reason</span>
          {/* No maxLength: it would cut a pasted reason, spaces and all, before the trim; the server's 400 names one
              still too long once trimmed. */}
          <textarea
            rows={3}
            value={draft.reason}
            onChange={(event) => set({ reason: event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">Review date</span>
          <input
            type="date"
            min={earliestUntil()}
            max={latestReviewDay()}
            value={draft.day}
            onChange={(event) => set({ day: event.target.value })}
          />
        </label>
      </fieldset>
      <p id={noteId} className="muted form-note">
        Findings under this Rule on these Devices open as Accepted until the review date. Setting
        one again for the same Rule and Devices replaces it.
      </p>
      {/* Outside the fieldset, so Set's busy is `aria-disabled`, not `disabled`, and focus stays on it (#585); the
          section sends nothing more. Cancel waits, disabled, while it sends. */}
      <div className="form-actions">
        <button
          type="submit"
          className="primary"
          disabled={!acceptanceReady(draft) && !setBusy}
          aria-disabled={setBusy ? "true" : undefined}
          aria-busy={setBusy ? "true" : undefined}
        >
          Set
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={props.onCancel}>
          Cancel
        </button>
      </div>
      {props.refusal !== null && (
        <p className="notice" role="alert">
          {props.refusal}
        </p>
      )}
    </form>
  );
}
