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
    Received { check, at }
}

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
    let taken = || {
        vec![
            answer(200, SPAN_TAKEN.to_owned()),
            answer(202, SCORE_TAKEN.to_owned()),
        ]
    };
    let langfuse = Stub::start(taken().into_iter().chain(taken()).chain(taken()).collect());
    let log = SharedLog::default();
    let (mut checks, _held) = checks_for(&langfuse, Duration::from_secs(10), &log);

    let once = received(posted(Some(ORG_A)), AT);
    checks.send(&once);
    checks.send(&once);
    // Another check of the same call, taken a moment later.
    checks.send(&received(
        posted(Some(ORG_A)),
        AT + Duration::from_millis(1),
    ));

    let scores: Vec<Value> = langfuse
        .asked()
        .into_iter()
        .filter(|asked| asked.line == "POST /api/public/scores")
        .map(|asked| asked.json()[0].clone())
        .collect();
    assert_eq!(scores.len(), 3);
    assert_eq!(scores[0], scores[1], "a resend is the same score");
    assert_ne!(scores[0]["id"], scores[2]["id"]);
    assert_ne!(scores[0]["traceId"], scores[2]["traceId"]);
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
