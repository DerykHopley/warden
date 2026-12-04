//! The checks thread's sends, over real HTTP on loopback, with `test_support`'s `Stub` as Langfuse.

use serde_json::{Value, json};

use super::*;
use crate::langfuse::testing::*;
use crate::test_support::laptop::ORG_A;
use crate::test_support::warden_stub::{Asked, Step, Stub, answer};

const SPAN_TAKEN: &str = r#"{"partialSuccess":{}}"#;
const SCORE_TAKEN: &str = r#"{"message":"Accepted"}"#;

/// When the relay took the check: 2027-01-15T08:00:00.250Z.
const AT: Duration = Duration::from_millis(1_800_000_000_250);

/// A check as the hook posts it: flagged, for `toolu_1` in session `s-1`, from `org`.
fn posted(org: Option<&str>) -> PostedCheck {
    let mut check = json!({
        "session_id": "s-1",
        "tool_name": "Bash",
        "tool_use_id": "toolu_1",
        "safeagents_check": "flagged",
        "safeagents_reason": "atif-scan: exfiltration (high)",
        "safeagents_signals": [{"id": "exfiltration", "severity": "high", "title": "Sends a file out"}],
    });
    if let Some(org) = org {
        check["organization_id"] = json!(org);
    }
    serde_json::from_value(check).unwrap()
}

fn received(check: PostedCheck, at: Duration) -> Received {
    Received {
        check,
        at,
        taken: Instant::now(),
    }
}

/// The check `posted` gives, for `tool_use_id` (none when `None`).
fn posted_for(tool_use_id: Option<&str>) -> PostedCheck {
    let mut check = posted(Some(ORG_A));
    check.tool_use_id = tool_use_id.map(str::to_owned);
    check
}

/// Claude Code's `claude_code.tool` span for `toolu_1`: its trace, its span, and when it ended,
/// 2027-01-15T08:00:01.500Z.
const TOOL_TRACE: &str = "4bf92f3577b34da6a3ce929d0e0e4736";
const TOOL_SPAN: &str = "00f067aa0ba902b7";
const TOOL_END: Duration = Duration::from_millis(1_800_000_001_500);

/// The tool span for `tool_use_id`, in `TOOL_TRACE`.
fn tool_span(tool_use_id: &str) -> ToolSpan {
    ToolSpan {
        tool_use_id: tool_use_id.to_owned(),
        trace: TOOL_TRACE.to_owned(),
        span: TOOL_SPAN.to_owned(),
        end: TOOL_END,
    }
}

/// Langfuse taking `n` checks: a span and a score each.
fn takes(n: usize) -> Vec<Step> {
    (0..n)
        .flat_map(|_| {
            [
                answer(200, SPAN_TAKEN.to_owned()),
                answer(202, SCORE_TAKEN.to_owned()),
            ]
        })
        .collect()
}

/// A started checks thread that waits `check_wait` for each check's tool span, sending to `langfuse` with the test
/// target, and the target it holds.
fn started(langfuse: &Stub, check_wait: Duration) -> (Hand, HeldTarget, SharedLog) {
    let log = SharedLog::default();
    let (checks, held) = checks_for(langfuse, Duration::from_secs(10), &log);
    let hand = checks.with_check_wait(check_wait).start().unwrap();
    (hand, held, log)
}

/// Hands `check` to the thread, as the relay does, but waiting for room in the queue when it's full, as a test can
/// hand more checks at once than it holds.
fn hand_check(hand: &Hand, check: PostedCheck) {
    let check = received(check, AT);
    loop {
        match hand.check(check.clone()) {
            Ok(()) => return,
            Err(Refused::Full) => std::thread::sleep(Duration::from_millis(1)),
            Err(Refused::Stopped) => panic!("the checks thread has stopped"),
        }
    }
}

/// A check's span post and its score post, as `(span, score)`.
fn span_and_score(asked: &[Asked]) -> (Value, Value) {
    assert_eq!(asked.len(), 2, "{asked:?}");
    assert_eq!(asked[0].line, "POST /api/public/otel/v1/traces");
    assert_eq!(asked[1].line, "POST /api/public/scores");
    (the_span(&asked[0]), asked[1].json()[0].clone())
}

/// The check is under `tool_span("toolu_1")` in its trace, and its score on the check's span there, at the tool
/// span's end.
fn assert_joined(span: &Value, score: &Value) {
    assert_eq!(span["name"], "safeagents.check", "{span}");
    assert_eq!(span["traceId"], TOOL_TRACE, "{span}");
    assert_eq!(span["parentSpanId"], TOOL_SPAN, "{span}");
    assert_ne!(span["spanId"], TOOL_SPAN, "{span}");
    assert_eq!(span["startTimeUnixNano"], "1800000001500000000", "{span}");
    assert_eq!(span["endTimeUnixNano"], "1800000001500000000", "{span}");
    assert_eq!(score["traceId"], TOOL_TRACE, "{score}");
    assert_eq!(score["observationId"], span["spanId"], "{score}");
    assert_eq!(score["dataType"], "CATEGORICAL", "{score}");
    assert_eq!(score["timestamp"], "2027-01-15T08:00:01.500Z", "{score}");
}

/// The check is the root of a trace of its own, at the time the relay took it.
fn assert_own_trace(span: &Value, score: &Value) {
    assert!(span.get("parentSpanId").is_none(), "not a root: {span}");
    assert_ne!(span["traceId"], TOOL_TRACE, "{span}");
    assert_eq!(span["startTimeUnixNano"], "1800000000250000000", "{span}");
    assert_eq!(score["traceId"], span["traceId"], "{score}");
    assert_eq!(score["observationId"], span["spanId"], "{score}");
    assert_eq!(score["timestamp"], "2027-01-15T08:00:00.250Z", "{score}");
}

/// Waits until `langfuse` was sent `n` requests, up to `within`, and gives back what it was sent.
fn asked_within(langfuse: &Stub, n: usize, within: Duration) -> Vec<Asked> {
    let until = Instant::now() + within;
    loop {
        let asked = langfuse.asked();
        if asked.len() >= n || Instant::now() > until {
            return asked;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Long enough for a check the thread was handed, and can send now, to reach the stub on a loaded machine; well
/// short of the waits the tests below count on it not reaching.
const SETTLES: Duration = Duration::from_secs(5);

/// A sender holding the test target, sending to `langfuse` and logging to `log`.
fn checks_for(langfuse: &Stub, wait: Duration, log: &SharedLog) -> (Checks, HeldTarget) {
    let held = HeldTarget::default();
    held.replace(Some(target()));
    let checks = Checks::new(
        held.clone(),
        Some(langfuse.url.to_string()),
        wait,
        Box::new(log.clone()),
    );
    (checks, held)
}

/// The one span in an OTLP body.
fn the_span(asked: &Asked) -> Value {
    let body = asked.json();
    let spans = body["resourceSpans"][0]["scopeSpans"][0]["spans"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(spans.len(), 1, "{body}");
    spans[0].clone()
}

/// The span's attributes, by key, with each value as it's written.
fn attributes(span: &Value) -> Vec<(String, Value)> {
    span["attributes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|attribute| {
            (
                attribute["key"].as_str().unwrap().to_owned(),
                attribute["value"].clone(),
            )
        })
        .collect()
}

fn string(value: &str) -> Value {
    json!({ "stringValue": value })
}

#[test]
fn a_check_reaches_langfuse_as_a_root_span_in_its_session_then_a_categorical_score() {
    let signals = r#"[{"id":"exfiltration","severity":"high","title":"Sends a file out"}]"#;
    // (row, the check, the attributes its span carries)
    let mut no_org = posted(None);
    no_org.tool_use_id = None;
    no_org.safeagents_reason = None;
    let rows = [
        (
            "with an org",
            posted(Some(ORG_A)),
            vec![
                ("session.id".to_owned(), string("s-1")),
                ("tool_use_id".to_owned(), string("toolu_1")),
                ("tool_name".to_owned(), string("Bash")),
                ("safeagents.check".to_owned(), string("flagged")),
                (
                    "safeagents.reason".to_owned(),
                    string("atif-scan: exfiltration (high)"),
                ),
                ("safeagents.signals".to_owned(), string(signals)),
                ("organization.id".to_owned(), string(ORG_A)),
                (
                    "langfuse.trace.tags".to_owned(),
                    json!({ "arrayValue": { "values": [string(&format!("anthropic-org:{ORG_A}"))] } }),
                ),
            ],
        ),
        (
            "with no org, no tool_use_id and no reason: untagged",
            no_org,
            vec![
                ("session.id".to_owned(), string("s-1")),
                ("tool_name".to_owned(), string("Bash")),
                ("safeagents.check".to_owned(), string("flagged")),
                ("safeagents.signals".to_owned(), string(signals)),
            ],
        ),
    ];
    for (row, check, expected) in rows {
        let langfuse = Stub::start(vec![
            answer(200, SPAN_TAKEN.to_owned()),
            answer(202, SCORE_TAKEN.to_owned()),
        ]);
        let log = SharedLog::default();
        let (mut checks, _held) = checks_for(&langfuse, Duration::from_secs(10), &log);

        checks.send(&received(check, AT));

        let asked = langfuse.asked();
        assert_eq!(asked.len(), 2, "{row}: {asked:?}");
        let (span_post, score_post) = (&asked[0], &asked[1]);
        assert_eq!(span_post.line, "POST /api/public/otel/v1/traces", "{row}");
        assert_eq!(span_post.header("authorization"), Some(BASIC), "{row}");
        assert_eq!(
            span_post.header("x-langfuse-ingestion-version"),
            Some("4"),
            "{row}"
        );
        assert_eq!(
            span_post.header("content-type"),
            Some("application/json"),
            "{row}"
        );
        let resource = &span_post.json()["resourceSpans"][0]["resource"]["attributes"];
        assert_eq!(
            resource,
            &json!([{ "key": "service.name", "value": string("guard-local") }]),
            "{row}"
        );
        let span = the_span(span_post);
        assert_eq!(span["name"], "safeagents.check", "{row}");
        assert!(
            span.get("parentSpanId").is_none(),
            "{row}: not a root {span}"
        );
        let (trace_id, span_id) = (
            span["traceId"].as_str().unwrap(),
            span["spanId"].as_str().unwrap(),
        );
        for (id, length) in [(trace_id, 32), (span_id, 16)] {
            assert!(
                id.len() == length && id.bytes().all(|b| b.is_ascii_hexdigit()),
                "{row}: {id}"
            );
        }
        // One instant: when the relay took it.
        assert_eq!(span["startTimeUnixNano"], "1800000000250000000", "{row}");
        assert_eq!(span["endTimeUnixNano"], "1800000000250000000", "{row}");
        assert_eq!(attributes(&span), expected, "{row}");

        assert_eq!(score_post.line, "POST /api/public/scores", "{row}");
        assert_eq!(score_post.header("authorization"), Some(BASIC), "{row}");
        assert_eq!(
            score_post.header("content-type"),
            Some("application/json"),
            "{row}"
        );
        assert_eq!(
            score_post.json(),
            json!([{
                "id": format!("safeagents.check-{span_id}"),
                "traceId": trace_id,
                "observationId": span_id,
                "name": "safeagents.check",
                "value": "flagged",
                "dataType": "CATEGORICAL",
                "timestamp": "2027-01-15T08:00:00.250Z",
            }]),
            "{row}"
        );
        assert_eq!(log.text(), "", "{row}");
    }
}

#[test]
fn langfuse_refusing_or_not_answering_drops_the_check_with_one_line_per_cause() {
    let wait = Duration::from_millis(400);
    let refused = |status| {
        answer(
            status,
            r#"{"message":"langfuse-body-text pk-lf-test-public"}"#.to_owned(),
        )
    };
    let span_taken = || answer(200, SPAN_TAKEN.to_owned());
    let langfuse = Stub::start(vec![
        // The span refused, twice: the second adds no line, and neither sends a score.
        refused(401),
        refused(401),
        // The score refused, twice.
        span_taken(),
        refused(500),
        span_taken(),
        refused(500),
        // A score Langfuse took only in part.
        span_taken(),
        answer(207, r#"{"accepted":0,"rejected":1}"#.to_owned()),
        // The span not answered in time: last, as the stub answers nothing else while it stalls.
        Step::Stall(wait * 3),
    ]);
    let log = SharedLog::default();
    let (mut checks, _held) = checks_for(&langfuse, wait, &log);

    for n in 0..6 {
        checks.send(&received(posted(Some(ORG_A)), AT + Duration::from_secs(n)));
    }

    let lines: Vec<String> = langfuse
        .asked()
        .into_iter()
        .map(|asked| asked.line)
        .collect();
    let (span, score) = ("POST /api/public/otel/v1/traces", "POST /api/public/scores");
    assert_eq!(
        lines,
        [span, span, span, score, span, score, span, score, span]
    );
    let text = log.text();
    assert_eq!(
        text,
        "guard-local: couldn't send a SafeAgents check's span to Langfuse: it answered 401 Unauthorized\n\
         guard-local: couldn't send a SafeAgents check's score to Langfuse: it answered 500 Internal Server Error\n\
         guard-local: couldn't send a SafeAgents check's score to Langfuse: it answered 207 Multi-Status\n\
         guard-local: couldn't send a SafeAgents check's span to Langfuse: it didn't answer within 400 ms\n"
    );
    assert_no_secret(&text);
    assert!(!text.contains("langfuse-body-text"), "{text}");
    assert!(
        !text.contains("s-1") && !text.contains("exfiltration"),
        "{text}"
    );
}

#[test]
fn a_207_for_the_span_is_taken_as_the_relay_takes_one_and_the_score_still_goes() {
    // OTLP answers a partly refused batch 200 with `partialSuccess`, and the relay's forward takes any 2xx: so does
    // the span's post. Only the scores endpoint's 207 says the score didn't go in whole.
    let langfuse = Stub::start(vec![
        answer(207, SPAN_TAKEN.to_owned()),
        answer(202, SCORE_TAKEN.to_owned()),
    ]);
    let log = SharedLog::default();
    let (mut checks, _held) = checks_for(&langfuse, Duration::from_secs(10), &log);

    checks.send(&received(posted(Some(ORG_A)), AT));

    let lines: Vec<String> = langfuse
        .asked()
        .into_iter()
        .map(|asked| asked.line)
        .collect();
    assert_eq!(
        lines,
        ["POST /api/public/otel/v1/traces", "POST /api/public/scores"]
    );
    assert_eq!(log.text(), "");
}

#[test]
fn a_target_dropped_before_the_check_is_sent_sends_nothing() {
    let langfuse = Stub::start(vec![
        answer(200, SPAN_TAKEN.to_owned()),
        answer(202, SCORE_TAKEN.to_owned()),
    ]);
    let log = SharedLog::default();
    let (mut checks, held) = checks_for(&langfuse, Duration::from_secs(10), &log);
    held.replace(None);

    checks.send(&received(posted(Some(ORG_A)), AT));

    assert!(langfuse.asked().is_empty(), "{:?}", langfuse.asked());
    assert_eq!(log.text(), "");
}

#[test]
fn the_scores_id_is_the_same_when_one_check_is_sent_again() {
    let tool = tool_span("toolu_1");
    // (row, the check, the tool span it's sent under, if any)
    let rows = [
        ("on its own trace", posted_for(Some("toolu_1")), None),
        ("joined", posted_for(Some("toolu_1")), Some(&tool)),
        ("with no tool_use_id", posted_for(None), None),
        // An empty one names no call: two checks in a session posted with one would share their ids.
        ("with an empty tool_use_id", posted_for(Some("")), None),
    ];
    // Each row's (span id, trace id) when the check is first sent.
    let mut first_ids = Vec::new();
    for (row, check, under) in rows {
        let names_its_call = check
            .tool_use_id
            .as_deref()
            .is_some_and(|id| !id.is_empty());
        let langfuse = Stub::start(takes(3));
        let log = SharedLog::default();
        let (mut checks, _held) = checks_for(&langfuse, Duration::from_secs(10), &log);

        let once = received(check.clone(), AT);
        checks.send_under(&once, under);
        checks.send_under(&once, under);
        // The same check posted again, taken a moment later.
        checks.send_under(&received(check, AT + Duration::from_millis(1)), under);

        let asked = langfuse.asked();
        assert_eq!(asked.len(), 6, "{row}: {asked:?}");
        let sent: Vec<(Value, Value)> = asked.chunks(2).map(span_and_score).collect();
        let (span, score) = &sent[0];
        first_ids.push((span["spanId"].clone(), span["traceId"].clone()));
        assert_eq!(
            sent[1], sent[0],
            "{row}: a resend is the same span and score"
        );
        let (later_span, later_score) = &sent[2];
        if !names_its_call {
            // Nothing of its own to derive ids from: the receipt time is in them.
            assert_ne!(later_score["id"], score["id"], "{row}");
            assert_ne!(later_score["traceId"], score["traceId"], "{row}");
            continue;
        }
        assert_eq!(later_span["spanId"], span["spanId"], "{row}");
        assert_eq!(later_span["traceId"], span["traceId"], "{row}");
        assert_eq!(later_score["id"], score["id"], "{row}");
        assert_eq!(later_score["traceId"], score["traceId"], "{row}");
        assert_eq!(
            later_score["observationId"], score["observationId"],
            "{row}"
        );
        if under.is_some() {
            assert_joined(later_span, later_score);
            assert_eq!(later_score, score, "{row}: the same timestamp too");
        } else {
            assert_own_trace(span, score);
        }
    }
    // A check's span id is its own, whether it's joined or not.
    assert_eq!(first_ids[0].0, first_ids[1].0);
}

#[test]
fn a_check_handed_before_its_tool_span_joins_it_when_the_span_passes_within_the_wait_once() {
    let check_wait = Duration::from_secs(3);
    let langfuse = Stub::start(takes(1));
    let (hand, _held, log) = started(&langfuse, check_wait);

    hand_check(&hand, posted_for(Some("toolu_1")));
    // Still waiting for its span.
    std::thread::sleep(Duration::from_millis(300));
    assert!(langfuse.asked().is_empty(), "{:?}", langfuse.asked());
    let handed = Instant::now();
    hand.spans(target(), vec![tool_span("toolu_1")]).unwrap();

    let asked = asked_within(&langfuse, 2, SETTLES);
    assert!(
        handed.elapsed() < check_wait,
        "sent at its wait, not its span"
    );
    let (span, score) = span_and_score(&asked);
    assert_joined(&span, &score);
    // Once: nothing more when its wait runs out.
    std::thread::sleep(check_wait);
    assert_eq!(langfuse.asked().len(), 2, "{:?}", langfuse.asked());
    assert_eq!(log.text(), "");
}

#[test]
fn a_check_with_no_tool_use_id_or_whose_span_never_passes_goes_on_its_own_trace_at_the_wait() {
    let check_wait = Duration::from_secs(2);
    // (row, the check, the tool spans handed after it)
    let rows = [
        (
            "no tool_use_id",
            posted_for(None),
            vec![tool_span("toolu_1")],
        ),
        (
            "its span never passes",
            posted_for(Some("toolu_1")),
            vec![tool_span("toolu_2")],
        ),
    ];
    for (row, check, spans) in rows {
        let langfuse = Stub::start(takes(1));
        let (hand, _held, _log) = started(&langfuse, check_wait);

        let handed = Instant::now();
        hand_check(&hand, check);
        hand.spans(target(), spans).unwrap();
        std::thread::sleep(check_wait / 2);
        assert!(langfuse.asked().is_empty(), "{row}: {:?}", langfuse.asked());

        let asked = asked_within(&langfuse, 2, check_wait + SETTLES);
        assert!(handed.elapsed() >= check_wait, "{row}");
        let (span, score) = span_and_score(&asked);
        assert_own_trace(&span, &score);
    }
}

#[test]
fn a_check_waiting_for_its_span_doesnt_hold_up_a_later_one_whose_span_passed() {
    let check_wait = Duration::from_secs(2);
    let langfuse = Stub::start(takes(2));
    let (hand, _held, _log) = started(&langfuse, check_wait);

    hand_check(&hand, posted_for(Some("toolu_waits")));
    hand.spans(target(), vec![tool_span("toolu_1")]).unwrap();
    hand_check(&hand, posted_for(Some("toolu_1")));

    // The later check reaches Langfuse first, under its span, while the first still waits.
    let asked = asked_within(&langfuse, 2, check_wait / 2);
    let (span, score) = span_and_score(&asked);
    assert_joined(&span, &score);
    // Then the first, at its wait, on its own trace.
    let asked = asked_within(&langfuse, 4, check_wait + SETTLES);
    assert_eq!(asked.len(), 4, "{asked:?}");
    let (span, score) = span_and_score(&asked[2..]);
    assert_own_trace(&span, &score);
    assert_eq!(attributes(&span)[1].1, string("toolu_waits"));
}

#[test]
fn a_tool_span_queued_while_another_check_is_sent_still_joins_its_check_in_its_wait() {
    let check_wait = Duration::from_millis(600);
    // The first check's span post stalls, holding the thread past the second check's wait.
    let stall = Duration::from_secs(2);
    let langfuse = Stub::start(
        std::iter::once(Step::Stall(stall))
            .chain(takes(1))
            .collect(),
    );
    let (hand, _held, _log) = started(&langfuse, check_wait);

    hand_check(&hand, posted_for(Some("toolu_first")));
    std::thread::sleep(Duration::from_millis(500));
    let second = Instant::now();
    hand_check(&hand, posted_for(Some("toolu_1")));
    // The first goes at its wait, and the thread waits on Langfuse for it.
    assert_eq!(asked_within(&langfuse, 1, check_wait + SETTLES).len(), 1);
    // The second's span reaches the queue within the second's wait, while the thread is still sending.
    hand.spans(target(), vec![tool_span("toolu_1")]).unwrap();
    assert!(
        second.elapsed() < check_wait,
        "the span came too late to test"
    );

    let asked = asked_within(&langfuse, 3, stall + SETTLES);
    assert_eq!(asked.len(), 3, "{asked:?}");
    let (span, score) = span_and_score(&asked[1..]);
    assert_joined(&span, &score);
}

#[test]
fn a_check_whose_tool_span_went_to_another_target_goes_on_its_own_trace_at_once() {
    let langfuse = Stub::start(takes(1));
    let (hand, held, _log) = started(&langfuse, Duration::from_secs(30));

    hand.spans(target(), vec![tool_span("toolu_1")]).unwrap();
    // Warden now holds another target: the tool span isn't in that Langfuse.
    held.replace(Some(
        device_target(HOST, "pk-lf-other-public", "sk-lf-other-secret").into(),
    ));
    hand_check(&hand, posted_for(Some("toolu_1")));

    let (span, score) = span_and_score(&asked_within(&langfuse, 2, SETTLES));
    assert_own_trace(&span, &score);
}

#[test]
fn past_max_waiting_the_longest_waiting_check_is_sent_at_once_on_its_own_trace() {
    let langfuse = Stub::start(takes(1));
    let (hand, held, _log) = started(&langfuse, Duration::from_secs(30));

    for n in 0..=MAX_WAITING {
        hand_check(&hand, posted_for(Some(&format!("toolu_{n}"))));
    }

    let asked = asked_within(&langfuse, 2, SETTLES);
    let (span, score) = span_and_score(&asked);
    assert_own_trace(&span, &score);
    assert_eq!(attributes(&span)[1].1, string("toolu_0"));
    // No other check went.
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(langfuse.asked().len(), 2, "{:?}", langfuse.asked());
    // The rest send nothing when their wait runs out, after the test.
    held.replace(None);
}

#[test]
fn the_kept_tool_spans_stop_at_seen_max_oldest_out() {
    let check_wait = Duration::from_secs(2);
    let langfuse = Stub::start(takes(2));
    let (hand, _held, _log) = started(&langfuse, check_wait);
    let span_for = |n: usize| tool_span(&format!("toolu_{n}"));

    hand.spans(target(), (0..SEEN_MAX).map(span_for).collect())
        .unwrap();
    // One more: the oldest, toolu_0, goes.
    hand.spans(target(), vec![span_for(SEEN_MAX)]).unwrap();
    hand_check(&hand, posted_for(Some("toolu_0")));
    hand_check(&hand, posted_for(Some("toolu_1")));

    // toolu_1's span is still kept: its check goes at once, under it.
    let asked = asked_within(&langfuse, 2, check_wait / 2);
    let (span, score) = span_and_score(&asked);
    assert_joined(&span, &score);
    assert_eq!(attributes(&span)[1].1, string("toolu_1"));
    // toolu_0's isn't: its check goes at its wait, on its own trace.
    let asked = asked_within(&langfuse, 4, check_wait + SETTLES);
    assert_eq!(asked.len(), 4, "{asked:?}");
    let (span, score) = span_and_score(&asked[2..]);
    assert_own_trace(&span, &score);
    assert_eq!(attributes(&span)[1].1, string("toolu_0"));
}

/// A checks thread run on its own queue, keeping tool spans `seen_for` and waiting `check_wait` for each check's: the
/// relay's end of its queue, how many tool spans it keeps (as it last counted them), and the thread.
fn running(
    langfuse: &Stub,
    seen_for: Duration,
    check_wait: Duration,
) -> (Hand, Arc<AtomicUsize>, std::thread::JoinHandle<()>) {
    let (checks, _held) = checks_for(langfuse, Duration::from_secs(10), &SharedLog::default());
    let checks = checks.with_check_wait(check_wait).with_seen_for(seen_for);
    let kept = Arc::clone(&checks.kept);
    let (hand, handover) = handover(MAX_WAITING, MAX_SPAN_BATCHES);
    let thread = std::thread::spawn(move || checks.run(handover));
    (hand, kept, thread)
}

/// Waits until `done` holds, up to `within`, and says whether it did.
fn holds_within(within: Duration, done: impl Fn() -> bool) -> bool {
    let until = Instant::now() + within;
    while !done() {
        if Instant::now() > until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

#[test]
fn a_kept_tool_span_is_dropped_at_its_keep_time_when_the_thread_gets_nothing_more() {
    let seen_for = Duration::from_secs(1);
    let check_wait = Duration::from_millis(300);
    let langfuse = Stub::start(takes(1));
    let (hand, kept, _thread) = running(&langfuse, seen_for, check_wait);

    let handed = Instant::now();
    hand.spans(target(), vec![tool_span("toolu_1"), tool_span("toolu_2")])
        .unwrap();
    assert!(holds_within(seen_for, || kept.load(Ordering::SeqCst) == 2));
    assert!(handed.elapsed() < seen_for, "kept too late to test");

    // Nothing more handed: at its keep time, the thread drops them.
    std::thread::sleep(seen_for.saturating_sub(handed.elapsed()));
    assert!(
        holds_within(SETTLES, || kept.load(Ordering::SeqCst) == 0),
        "still keeping {}",
        kept.load(Ordering::SeqCst)
    );

    // A check handed after the keep time goes at its wait, on a trace of its own.
    let checked = Instant::now();
    hand_check(&hand, posted_for(Some("toolu_1")));
    let asked = asked_within(&langfuse, 2, check_wait + SETTLES);
    assert!(checked.elapsed() >= check_wait, "sent before its wait");
    let (span, score) = span_and_score(&asked);
    assert_own_trace(&span, &score);
}

#[test]
fn a_thread_keeping_tool_spans_still_ends_once_the_relay_is_gone_and_no_check_waits() {
    let langfuse = Stub::start(Vec::new());
    let (hand, kept, thread) = running(&langfuse, SEEN_FOR, Duration::from_secs(30));

    hand.spans(target(), vec![tool_span("toolu_1")]).unwrap();
    assert!(holds_within(SETTLES, || kept.load(Ordering::SeqCst) == 1));
    drop(hand);

    assert!(
        holds_within(SETTLES, || thread.is_finished()),
        "the kept span kept the thread running"
    );
    assert!(langfuse.asked().is_empty(), "{:?}", langfuse.asked());
}

#[test]
fn a_target_dropped_while_a_check_waits_sends_nothing_for_it() {
    let check_wait = Duration::from_millis(800);
    // (row, the tool spans handed once the target is dropped)
    let rows = [
        ("its span passes", vec![tool_span("toolu_1")]),
        ("its wait runs out", Vec::new()),
    ];
    for (row, spans) in rows {
        let langfuse = Stub::start(takes(1));
        let (hand, held, log) = started(&langfuse, check_wait);

        hand_check(&hand, posted_for(Some("toolu_1")));
        held.replace(None);
        hand.spans(target(), spans).unwrap();

        std::thread::sleep(check_wait * 2);
        assert!(langfuse.asked().is_empty(), "{row}: {:?}", langfuse.asked());
        assert_eq!(log.text(), "", "{row}");
    }
}

#[test]
fn a_timestamp_is_iso_8601_utc_to_the_millisecond() {
    for (at, text) in [
        (Duration::ZERO, "1970-01-01T00:00:00.000Z"),
        (Duration::from_secs(951_782_400), "2000-02-29T00:00:00.000Z"),
        (Duration::from_secs(951_868_799), "2000-02-29T23:59:59.000Z"),
        (AT, "2027-01-15T08:00:00.250Z"),
        (
            Duration::from_nanos(4_102_444_800_999_999_999),
            "2100-01-01T00:00:00.999Z",
        ),
    ] {
        assert_eq!(timestamp(at), text);
    }
}
