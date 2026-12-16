// The detail card's Session section (docs/design.md: Session section (Detail card)): an Agent session Finding's
// session record, then its evidence. The record (the developer's pseudonym, and when the session started, ended and
// was judged) is asked when the card opens, once /api/me says the session is in the Finding's Team; the evidence is
// from the Finding alone, so it shows at once. The hash of every event read (by the Judge, or by Warden itself for a
// SafeAgents-flagged Finding), how many were read and cited, then each cited event, in `seq` order: its place, time,
// name, tool and text. Every event's text is shown as text, never as markup, with its line breaks kept.
import {
  SAFEAGENTS_FLAGGED_RULE,
  type RuleId,
  type AgentSessionBody,
  type Finding,
  type SessionEvidence,
} from "@warden/contracts";
import { useCallback, useId } from "react";
import {
  fetchSessionRecordInTeam,
  NO_SESSION_RECORD,
  NOT_ENDED,
  notJudged,
  NOT_NAMED,
  SESSION_FAILED,
  SESSION_LOADING,
  shortPseudonym,
  timeOrNone,
} from "./agent-session.ts";
import { sentence, tryAgainIn, type GetToken } from "./api.ts";
import { dayAndTimeWords } from "./date-words.ts";
import { useRetryFocus, useWardenCall } from "./warden-call.tsx";

/**
 * "The Judge read 42 events and relied on these 2.", in the singular for one of either. A SafeAgents-flagged Finding
 * is Warden's own read, never the model's (#1078): "Warden read 42 events and found these 2 SafeAgents checks.".
 */
export function eventsReadWords(ruleId: RuleId, read: number, kept: number): string {
  const events = read === 1 ? "1 event" : `${read} events`;
  const these = kept === 1 ? "this 1" : `these ${kept}`;
  if (ruleId === SAFEAGENTS_FLAGGED_RULE) {
    const checks = kept === 1 ? "SafeAgents check" : "SafeAgents checks";
    return `Warden read ${events} and found ${these} ${checks}.`;
  }
  return `The Judge read ${events} and relied on ${these}.`;
}

export function SessionSection(props: {
  finding: Finding;
  session: SessionEvidence;
  getToken: GetToken;
  onSessionEnded: () => void;
}) {
  const { finding, session, getToken } = props;
  const headingId = useId();
  // A new focus is a new Finding id: the record is asked again, and the earlier ask's answer dropped.
  const call = useCallback(
    () => fetchSessionRecordInTeam(getToken, finding.team, finding.id),
    [getToken, finding.team, finding.id],
  );
  const { result, refresh } = useWardenCall(call, props.onSessionEnded);
  // Retry, busy while it asks again; once the record or a 404 takes its place, focus goes to the heading.
  const {
    retry,
    retryBusy,
    retryRef,
    fallbackRef: headingRef,
  } = useRetryFocus(call, result, refresh);

  return (
    <section className="session-section" aria-labelledby={headingId}>
      <h4 id={headingId} ref={headingRef} tabIndex={-1}>
        Session
      </h4>
      {result === "loading" ? (
        <p className="session-record-line muted">{SESSION_LOADING}</p>
      ) : result.kind === "not-found" ? (
        <p className="session-record-line muted">
          {result.error === null ? NO_SESSION_RECORD : sentence(result.error)}
        </p>
      ) : result.kind === "record" || result.kind === "session-ended" ? null : (
        <p className="session-record-failed">
          <span className="muted">
            {result.kind === "too-many-attempts" ? tryAgainIn(result.retryAfter) : SESSION_FAILED}
          </span>
          {/* Named apart from the Proposals' and the Fix PR's Retry, which can show in the same card. */}
          <button
            ref={retryRef}
            type="button"
            className="secondary"
            onClick={retry}
            aria-disabled={retryBusy ? "true" : undefined}
            aria-busy={retryBusy}
            aria-label="Retry the session"
          >
            Retry
          </button>
        </p>
      )}
      <dl className="detail-fields">
        {result !== "loading" && result.kind === "record" && (
          <SessionRecordRows record={result.record} />
        )}
        <dt>Events hash</dt>
        <dd>
          <code className="session-hash">{session.events_hash}</code>
        </dd>
        <dt>Events</dt>
        <dd>
          <p className="session-read">
            {eventsReadWords(finding.rule_id, session.events_read, session.events.length)}
          </p>
          {/* `SessionEvidence` keeps them in `seq` order: its parse refuses any other. */}
          <ul className="session-events">
            {session.events.map((event) => (
              <li key={event.seq} className="session-event">
                <p className="session-event-head">
                  <strong>Event {event.seq + 1}</strong>
                  <time dateTime={event.at}>{dayAndTimeWords(event.at)}</time>
                  <span>{event.name}</span>
                  {event.tool !== undefined && (
                    <code className="session-event-tool">{event.tool}</code>
                  )}
                </p>
                <pre className="session-event-text">{event.text}</pre>
              </li>
            ))}
          </ul>
        </dd>
      </dl>
    </section>
  );
}

function SessionRecordRows({ record }: { record: AgentSessionBody }) {
  return (
    <>
      <dt>Developer</dt>
      <dd>
        {record.developer === null ? (
          NOT_NAMED
        ) : (
          <>
            pseudonym <code className="session-pseudonym">{shortPseudonym(record.developer)}</code>
          </>
        )}
      </dd>
      <dt>Started</dt>
      <dd>
        <time dateTime={record.started_at}>{dayAndTimeWords(record.started_at)}</time>
      </dd>
      <dt>Ended</dt>
      <dd>{timeOrNone(record.ended_at, NOT_ENDED)}</dd>
      <dt>Judged</dt>
      <dd>{timeOrNone(record.judged_at, notJudged(record))}</dd>
    </>
  );
}
