//! The relay over real HTTP on loopback, with `test_support`'s `Stub` as Langfuse and a target already held.

use std::io::Cursor;

use serde_json::json;

use super::*;
use crate::hook::RELAY_WAIT;
use crate::langfuse::checks::handover;
use crate::langfuse::testing::*;
use crate::test_support::laptop::{ORG_A, ORG_B};
use crate::test_support::warden_stub::{Step, Stub, answer};

const ACCEPTED: &str = r#"{"partialSuccess":{}}"#;

/// A relay holding the test target, and the Langfuse stub it sends to.
fn relay_with_target(steps: Vec<Step>, waits: Waits) -> (RunningRelay, Stub) {
    let langfuse = Stub::start(steps);
    let held = HeldTarget::default();
    held.replace(Some(target()));
    (start_relay(&held, &langfuse, waits), langfuse)
}

/// The headers the forward may carry: its own three, and what HTTP itself needs.
const FORWARDED_HEADERS: [&str; 6] = [
    "authorization",
    "x-langfuse-ingestion-version",
    "content-type",
    "content-length",
    "host",
    "accept",
];

#[test]
fn it_forwards_with_the_key_and_its_own_headers_and_none_of_the_callers() {
    let (relay, langfuse) = relay_with_target(vec![answer(200, ACCEPTED.to_owned())], test_waits());
    let body = traces(None, None).to_string();
    let address = relay.address;
    let answered = send(
        relay.address,
        format!(
            "POST /v1/traces HTTP/1.1\r\nHost: {address}\r\nContent-Type: application/json\r\n\
             Authorization: Bearer caller-own-token\r\nX-Caller-Header: caller-own-value\r\n\
             User-Agent: caller-agent\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .as_bytes(),
    );

    assert_eq!(
        (answered.status, answered.body.as_str()),
        (200, "{}"),
        "{answered:?}"
    );
    let asked = langfuse.asked();
    assert_eq!(asked.len(), 1, "{asked:?}");
    let forward = &asked[0];
    assert_eq!(forward.line, "POST /api/public/otel/v1/traces");
    assert_eq!(forward.header("authorization"), Some(BASIC));
    assert_eq!(forward.header("x-langfuse-ingestion-version"), Some("4"));
    assert_eq!(forward.header("content-type"), Some("application/json"));
    for (name, value) in &forward.headers {
        assert!(
            FORWARDED_HEADERS.contains(&name.as_str()),
            "forwarded {name}: {value}"
        );
        assert!(
            !value.contains("caller"),
            "forwarded the caller's {name}: {value}"
        );
    }
    assert_eq!(
        forward.body,
        body.as_bytes(),
        "a body with no org goes as it came"
    );
    assert_no_secret(&answered.text);
    assert_no_secret(&relay.log.text());
}

#[test]
fn it_tags_each_span_with_its_org_where_one_is_known() {
    let org = ORG_A.to_ascii_uppercase();
    let tag = format!("anthropic-org:{ORG_A}");
    let tag = tag.as_str();
    let with_org = || json!([attribute("organization.id", &org)]);
    // (row, posted, forwarded)
    let rows = [
        (
            "the span's own organization.id",
            traces(None, Some(with_org())),
            traces(
                None,
                Some(json!([attribute("organization.id", &org), tags(&[tag])])),
            ),
        ),
        (
            "the resource's organization.id",
            traces(Some(with_org()), None),
            traces(Some(with_org()), Some(json!([tags(&[tag])]))),
        ),
        (
            "a span already tagged",
            traces(
                None,
                Some(json!([
                    attribute("organization.id", &org),
                    tags(&["team:x"])
                ])),
            ),
            traces(
                None,
                Some(json!([
                    attribute("organization.id", &org),
                    tags(&["team:x", tag])
                ])),
            ),
        ),
        (
            "no organization.id",
            traces(None, Some(json!([attribute("session.id", "s-1")]))),
            traces(None, Some(json!([attribute("session.id", "s-1")]))),
        ),
        (
            "an organization.id that isn't a UUID",
            traces(
                None,
                Some(json!([attribute("organization.id", "org-not-a-uuid")])),
            ),
            traces(
                None,
                Some(json!([attribute("organization.id", "org-not-a-uuid")])),
            ),
        ),
    ];
    for (row, posted, forwarded) in rows {
        let (relay, langfuse) =
            relay_with_target(vec![answer(200, ACCEPTED.to_owned())], test_waits());
        let answered = post_traces(relay.address, &posted.to_string());
        assert_eq!(answered.status, 200, "{row}: {answered:?}");
        let asked = langfuse.asked();
        assert_eq!(asked.len(), 1, "{row}");
        assert_eq!(asked[0].json(), forwarded, "{row}");
    }
}

#[test]
fn a_tag_already_there_isnt_added_twice() {
    let tag = format!("anthropic-org:{ORG_B}");
    let mut posted = traces(
        None,
        Some(json!([
            attribute("organization.id", ORG_B),
            tags(&[tag.as_str()])
        ])),
    );
    let before = posted.clone();
    assert_eq!(tag_orgs(&mut posted), Ok(false));
    assert_eq!(posted, before);
}

#[test]
fn langfuse_refusing_or_not_answering_gives_502_and_one_log_line_per_cause() {
    let unauthorized = || {
        answer(
            401,
            r#"{"message":"Invalid credentials pk-lf-test-public"}"#.to_owned(),
        )
    };
    let failing = || answer(500, "Internal Server Error".to_owned());
    // (row, Langfuse's two answers, the wait, the line)
    let rows = [
        (
            "a 401",
            vec![unauthorized(), unauthorized()],
            test_waits(),
            "it answered 401 Unauthorized",
        ),
        (
            "a 500",
            vec![failing(), failing()],
            test_waits(),
            "it answered 500 Internal Server Error",
        ),
        (
            "no answer in time",
            vec![
                Step::Stall(Duration::from_secs(2)),
                Step::Stall(Duration::from_secs(2)),
            ],
            Waits {
                forward: Duration::from_millis(300),
                ..test_waits()
            },
            "it didn't answer within 300 ms",
        ),
    ];
    for (row, steps, waits, line) in rows {
        let (relay, langfuse) = relay_with_target(steps, waits);
        let body = traces(None, None).to_string();
        for _ in 0..2 {
            let answered = post_traces(relay.address, &body);
            assert_eq!(
                (answered.status, answered.body.as_str()),
                (502, "{}"),
                "{row}: {answered:?}"
            );
            assert_no_secret(&answered.text);
            assert!(
                !answered.text.contains("Invalid credentials"),
                "{row}: {answered:?}"
            );
        }
        let log = relay.log.text();
        assert_eq!(
            log,
            format!("guard-local: couldn't relay traces to Langfuse: {line}\n"),
            "{row}"
        );
        assert_no_secret(&log);
        drop(langfuse);
    }
}

#[test]
fn after_a_success_the_same_failure_is_logged_again() {
    let unauthorized = || answer(401, "{}".to_owned());
    let (relay, _langfuse) = relay_with_target(
        vec![
            unauthorized(),
            answer(200, ACCEPTED.to_owned()),
            unauthorized(),
        ],
        test_waits(),
    );
    let body = traces(None, None).to_string();
    let statuses: Vec<u16> = (0..3)
        .map(|_| post_traces(relay.address, &body).status)
        .collect();
    assert_eq!(statuses, [502, 200, 502]);
    assert_eq!(
        relay
            .log
            .text()
            .matches("it answered 401 Unauthorized")
            .count(),
        2
    );
}

#[test]
fn it_refuses_what_isnt_an_otlp_json_post_and_forwards_none_of_it() {
    // One relay for every row: none of them forwards, and each is answered on a connection of its own.
    let (relay, langfuse) = relay_with_target(Vec::new(), test_waits());
    let host = relay.address;
    let traces_body = traces(None, None).to_string();
    let post = |content_type: &str, extra: &str, body: &str| {
        format!(
            "POST /v1/traces HTTP/1.1\r\nHost: {host}\r\nContent-Type: {content_type}\r\n{extra}Content-Length: {}\r\n\r\n{body}",
            body.len()
        )
    };
    // (row, the request, the status)
    let rows = [
        (
            "a GET",
            format!("GET /v1/traces HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            404,
        ),
        (
            "another path",
            post("application/json", "", &traces_body).replace("/v1/traces", "/v1/logs"),
            404,
        ),
        (
            "a Content-Length over 4 MiB",
            format!(
                "POST /v1/traces HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                MAX_BODY + 1
            ),
            413,
        ),
        (
            "a Content-Length over 4 MiB, with its body sent",
            post("application/json", "", &"a".repeat(MAX_BODY + 1)),
            413,
        ),
        (
            "a chunk over 4 MiB",
            format!(
                "POST /v1/traces HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n",
                MAX_BODY + 1
            ),
            413,
        ),
        (
            "a text Content-Type",
            post("text/plain", "", &traces_body),
            415,
        ),
        (
            "a gzip Content-Encoding",
            post(
                "application/json",
                "Content-Encoding: gzip\r\n",
                &traces_body,
            ),
            415,
        ),
        (
            "a body that isn't JSON",
            post("application/json", "", "{\"resourceSpans\": ["),
            400,
        ),
        (
            "JSON without resourceSpans",
            post("application/json", "", r#"{"spans":[]}"#),
            400,
        ),
        (
            "resourceSpans that isn't an array",
            post("application/json", "", r#"{"resourceSpans":{}}"#),
            400,
        ),
        (
            "a span that isn't an object",
            post(
                "application/json",
                "",
                r#"{"resourceSpans":[{"scopeSpans":[{"spans":[7]}]}]}"#,
            ),
            400,
        ),
    ];
    for (row, request, status) in rows {
        let answered = send(relay.address, request.as_bytes());
        assert_eq!(answered.status, status, "{row}: {answered:?}");
        assert!(
            langfuse.asked().is_empty(),
            "{row}: forwarded {:?}",
            langfuse.asked()
        );
        assert_no_secret(&answered.text);
    }
}

#[test]
fn a_content_length_body_and_a_chunked_body_are_both_forwarded() {
    let accepted = || answer(200, ACCEPTED.to_owned());
    let (relay, langfuse) = relay_with_target(vec![accepted(), accepted()], test_waits());
    let host = relay.address;
    let body = traces(None, Some(json!([attribute("organization.id", ORG_A)])));
    let text = body.to_string();
    let (first, second) = text.split_at(text.len() / 2);
    let rows = [
        (
            "Content-Length",
            format!(
                "POST /v1/traces HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\n\r\n{text}",
                text.len()
            ),
        ),
        (
            "chunked",
            format!(
                "POST /v1/traces HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n\
                 {:x}\r\n{first}\r\n{:x};ext=1\r\n{second}\r\n0\r\n\r\n",
                first.len(),
                second.len()
            ),
        ),
    ];
    let mut expected = body.clone();
    assert_eq!(tag_orgs(&mut expected), Ok(true));
    for (sent, (row, request)) in rows.into_iter().enumerate() {
        let answered = send(relay.address, request.as_bytes());
        assert_eq!(answered.status, 200, "{row}: {answered:?}");
        let asked = langfuse.asked();
        assert_eq!(asked.len(), sent + 1, "{row}");
        assert_eq!(asked[sent].json(), expected, "{row}");
    }
}

#[test]
fn a_request_that_stops_sending_is_closed_and_the_next_one_is_answered() {
    let waits = Waits {
        idle: Duration::from_millis(300),
        ..test_waits()
    };
    let (relay, langfuse) = relay_with_target(vec![answer(200, ACCEPTED.to_owned())], waits);
    let mut stalled = TcpStream::connect(relay.address).unwrap();
    stalled
        .set_read_timeout(Some(crate::test_support::TEST_WAIT))
        .unwrap();
    stalled
        .write_all(
            format!(
                "POST /v1/traces HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{{",
                relay.address
            )
            .as_bytes(),
        )
        .unwrap();
    let mut said = Vec::new();
    // Closed unanswered: an end of file, or a reset.
    let _ = stalled.read_to_end(&mut said);
    assert!(said.is_empty(), "{:?}", String::from_utf8_lossy(&said));

    let answered = post_traces(relay.address, &traces(None, None).to_string());
    assert_eq!(answered.status, 200, "{answered:?}");
    assert_eq!(langfuse.asked().len(), 1);
}

#[test]
fn a_chunked_body_is_refused_as_soon_as_it_passes_the_limit() {
    let mut over = Cursor::new(b"4\r\nabcd\r\n4\r\nefgh\r\n0\r\n\r\n".to_vec());
    assert_eq!(read_chunked(&mut over, 7), Err(BodyError::TooLarge));
    assert_eq!(
        over.position(),
        12,
        "read past the size of the chunk that passed the limit"
    );

    let mut within = Cursor::new(b"4\r\nabcd\r\n4\r\nefgh\r\n0\r\n\r\n".to_vec());
    assert_eq!(read_chunked(&mut within, 8), Ok(b"abcdefgh".to_vec()));

    let mut trailers = Cursor::new(b"1\r\na\r\n0\r\nX-Trailer: 1\r\n\r\n".to_vec());
    assert_eq!(read_chunked(&mut trailers, 8), Ok(b"a".to_vec()));

    let mut bad = Cursor::new(b"zz\r\nabcd\r\n".to_vec());
    assert_eq!(read_chunked(&mut bad, 8), Err(BodyError::Bad));
}

#[test]
fn a_header_too_long_is_refused() {
    let (relay, langfuse) = relay_with_target(vec![answer(200, ACCEPTED.to_owned())], test_waits());
    let long = "a".repeat(MAX_HEAD + 1);
    let answered = send(
        relay.address,
        format!("POST /v1/traces HTTP/1.1\r\nX-Long: {long}\r\n\r\n").as_bytes(),
    );
    assert_eq!(answered.status, 400, "{answered:?}");
    assert!(langfuse.asked().is_empty());
}

#[test]
fn a_request_naming_another_host_is_refused_and_forwards_nothing() {
    let (relay, langfuse) = relay_with_target(vec![answer(200, ACCEPTED.to_owned())], test_waits());
    let port = relay.address.port();
    let body = traces(None, None).to_string();
    let post = |host_lines: &str| {
        format!(
            "POST /v1/traces HTTP/1.1\r\n{host_lines}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
    };
    // (row, its Host lines). A web page that reaches the relay through DNS rebinding sends its own host name.
    let rows = [
        (
            "a web page's host name, by DNS rebinding",
            format!("Host: attacker.example:{port}\r\n"),
        ),
        ("no Host", String::new()),
        (
            "127.0.0.1 without its port",
            "Host: 127.0.0.1\r\n".to_owned(),
        ),
        (
            "another port",
            format!("Host: 127.0.0.1:{}\r\n", port.checked_add(1).unwrap_or(1)),
        ),
        (
            "two Hosts",
            format!("Host: 127.0.0.1:{port}\r\nHost: attacker.example:{port}\r\n"),
        ),
    ];
    for (row, host_lines) in rows {
        let answered = send(relay.address, post(&host_lines).as_bytes());
        assert_eq!(
            (answered.status, answered.body.as_str()),
            (421, "{}"),
            "{row}: {answered:?}"
        );
        assert_no_secret(&answered.text);
    }
    assert!(
        langfuse.asked().is_empty(),
        "forwarded {:?}",
        langfuse.asked()
    );

    let answered = send(
        relay.address,
        post(&format!("Host: LocalHost:{port}\r\n")).as_bytes(),
    );
    assert_eq!(answered.status, 200, "localhost: {answered:?}");
    assert_eq!(langfuse.asked().len(), 1);
}

/// Connects and sends `head`, then one byte of body every 100 ms for `how_long`. Says how soon a write failed (the
/// relay closed the connection), if one did.
fn trickle(
    address: SocketAddr,
    head: String,
    how_long: Duration,
) -> std::thread::JoinHandle<Option<Duration>> {
    // Connected here, so the relay takes it before any later connection.
    let mut stream = TcpStream::connect(address).unwrap();
    stream.write_all(head.as_bytes()).unwrap();
    std::thread::spawn(move || {
        let started = Instant::now();
        while started.elapsed() < how_long {
            if stream.write_all(b"a").is_err() {
                return Some(started.elapsed());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        None
    })
}

#[test]
fn a_caller_that_sends_too_slowly_is_cut_off_at_the_connections_deadline() {
    // Each byte comes well within the idle limit; the connection as a whole takes longer than its total.
    let waits = Waits {
        idle: Duration::from_millis(500),
        total: Duration::from_secs(1),
        ..test_waits()
    };
    let trickling = Duration::from_secs(8);
    // (row, the slow request's path): a body the relay reads, or one it drains after refusing the request.
    let rows = [
        ("a body the relay reads", "/v1/traces"),
        ("a body drained after a 404", "/v1/logs"),
    ];
    for (row, path) in rows {
        let (relay, langfuse) = relay_with_target(vec![answer(200, ACCEPTED.to_owned())], waits);
        let head = format!(
            "POST {path} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nContent-Length: 100000\r\n\r\n",
            relay.address
        );
        let slow = trickle(relay.address, head, trickling);
        let started = Instant::now();
        let answered = post_traces(relay.address, &traces(None, None).to_string());
        let waited = started.elapsed();

        assert_eq!(answered.status, 200, "{row}: {answered:?}");
        assert!(
            waited < RELAY_WAIT,
            "{row}: the next request waited {waited:?} behind the slow one"
        );
        assert!(
            slow.join().unwrap().is_some(),
            "{row}: the slow request was never closed"
        );
        assert_eq!(langfuse.asked().len(), 1, "{row}");
    }
}

#[test]
fn chunk_size_lines_and_trailers_count_against_a_budget_of_their_own() {
    // Trailers with no end: each line is short, together they pass the budget.
    let mut trailers = b"1\r\na\r\n0\r\n".to_vec();
    trailers.extend("X-Trailer: 1\r\n".repeat(MAX_FRAMING / 14 + 1).as_bytes());
    trailers.extend(b"\r\n");
    assert_eq!(
        read_chunked(&mut Cursor::new(trailers), MAX_BODY),
        Err(BodyError::TooLarge)
    );

    // One-byte chunks: the body stays small, its size lines don't.
    let mut chunks = "1\r\na\r\n".repeat(MAX_FRAMING / 3 + 1).into_bytes();
    chunks.extend(b"0\r\n\r\n");
    assert_eq!(
        read_chunked(&mut Cursor::new(chunks), MAX_BODY),
        Err(BodyError::TooLarge)
    );
}

#[test]
fn a_relay_thread_that_doesnt_start_is_kept_and_started_at_a_later_round() {
    let langfuse = Stub::start(vec![answer(200, ACCEPTED.to_owned())]);
    let held = HeldTarget::default();
    held.replace(Some(target()));
    // A spare port, freed at once.
    let address = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    let mut listen = RelayListen::new(
        address,
        relay_for(&held, &langfuse, test_waits(), &SharedLog::default()),
    );
    let mut log = SharedLog::default();
    let no_threads_left = |_: Box<dyn FnOnce() + Send>| Err(io::Error::other("no threads left"));

    assert!(
        !listen.start_with(&mut log, &no_threads_left),
        "a relay that never started was taken as started"
    );
    assert!(!listen.start_with(&mut log, &no_threads_left));
    assert_eq!(
        log.text(),
        "guard-local: couldn't start the trace relay, so traces aren't relayed: no threads left\n"
    );

    assert!(listen.try_start(&mut log), "{}", log.text());
    let answered = post_traces(address, &traces(None, None).to_string());
    assert_eq!(answered.status, 200, "{answered:?}");
}

// SafeAgents checks (slice 18b-3a): the hook posts each to `CHECKS_PATH`.

/// A check as the hook posts it.
fn check_body() -> serde_json::Value {
    json!({
        "session_id": "s-1",
        "tool_name": "Bash",
        "tool_use_id": "toolu_1",
        "safeagents_check": "flagged",
        "safeagents_reason": "atif-scan: exfiltration (high)",
        "safeagents_signals": [{"id": "exfiltration", "severity": "high", "title": "Sends a file out"}],
        "organization_id": ORG_A,
    })
}

#[test]
fn the_relay_answers_a_check_as_it_does_traces_one_row_per_case() {
    let (relay, langfuse) = relay_with_target(
        vec![
            answer(200, ACCEPTED.to_owned()),
            answer(202, r#"{"message":"Accepted"}"#.to_owned()),
        ],
        test_waits(),
    );
    let held = relay.held.clone();
    let address = relay.address;
    let port = address.port();
    let body = check_body().to_string();
    let post = |host: &str, content_type: &str, body: &str| {
        format!(
            "POST {CHECKS_PATH} HTTP/1.1\r\nHost: {host}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
    };
    let without = |field: &str| {
        let mut check = check_body();
        check.as_object_mut().unwrap().remove(field);
        check.to_string()
    };
    let with = |field: &str, value: serde_json::Value| {
        let mut check = check_body();
        check[field] = value;
        check.to_string()
    };
    let json = "application/json";
    let here = address.to_string();
    // (row, whether a target is held, the request, the status, the body). The check taken comes last: the thread
    // sends it after the answer, and a later row's target dropped would stop it.
    let rows = [
        (
            "no target held",
            false,
            post(&here, json, &body),
            403,
            NO_TARGET,
        ),
        (
            "a check that's neither flagged nor suspicious",
            true,
            post(&here, json, &with("safeagents_check", json!("passed"))),
            400,
            "{}",
        ),
        (
            "no session_id",
            true,
            post(&here, json, &without("session_id")),
            400,
            "{}",
        ),
        (
            "a field a check doesn't have",
            true,
            post(&here, json, &with("arguments", json!("curl -d @.env"))),
            400,
            "{}",
        ),
        (
            "not JSON",
            true,
            post(&here, json, "{\"session_id\":"),
            400,
            "{}",
        ),
        (
            "a web page's host name, by DNS rebinding",
            true,
            post(&format!("attacker.example:{port}"), json, &body),
            421,
            "{}",
        ),
        (
            "a text Content-Type",
            true,
            post(&here, "text/plain", &body),
            415,
            "{}",
        ),
        (
            "a Content-Length over 4 MiB",
            true,
            format!(
                "POST {CHECKS_PATH} HTTP/1.1\r\nHost: {here}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                MAX_BODY + 1
            ),
            413,
            "{}",
        ),
        (
            "a GET",
            true,
            format!("GET {CHECKS_PATH} HTTP/1.1\r\nHost: {here}\r\n\r\n"),
            404,
            "{}",
        ),
        ("a check taken", true, post(&here, json, &body), 202, "{}"),
    ];
    for (row, holding, request, status, answer_body) in rows {
        held.replace(holding.then(target));
        let answered = send(address, request.as_bytes());
        assert_eq!(
            (answered.status, answered.body.as_str()),
            (status, answer_body),
            "{row}: {answered:?}"
        );
        assert_no_secret(&answered.text);
        if status != 202 {
            assert!(
                langfuse.asked().is_empty(),
                "{row}: sent {:?}",
                langfuse.asked()
            );
        }
    }

    // The check taken reaches Langfuse, after its answer: a span, then a score.
    let asked = wait_for_asked(&langfuse, 2);
    let lines: Vec<&str> = asked.iter().map(|asked| asked.line.as_str()).collect();
    assert_eq!(
        lines,
        ["POST /api/public/otel/v1/traces", "POST /api/public/scores"]
    );
    assert_eq!(asked[1].json()[0]["value"], "flagged");
    assert_no_secret(&relay.log.text());
}

#[test]
fn a_relay_with_no_checks_thread_takes_no_check() {
    let langfuse = Stub::start(Vec::new());
    let held = HeldTarget::default();
    held.replace(Some(target()));
    let relay = relay_for(&held, &langfuse, test_waits(), &SharedLog::default());
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || relay.serve(listener));

    let answered = post_check(address, &check_body().to_string());

    assert_eq!(answered.status, 404, "{answered:?}");
    assert!(langfuse.asked().is_empty());
}

#[test]
fn a_check_the_checks_thread_cant_take_is_dropped_with_one_line_per_cause() {
    let langfuse = Stub::start(Vec::new());
    let held = HeldTarget::default();
    held.replace(Some(target()));
    let log = SharedLog::default();
    // A checks thread with room for one check, which reads none: the first is taken, the next find it full.
    let (hand, checks) = handover(1, 1);
    let relay = relay_for(&held, &langfuse, test_waits(), &log).with_checks(hand);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || relay.serve(listener));
    let body = check_body().to_string();

    let statuses: Vec<u16> = (0..3).map(|_| post_check(address, &body).status).collect();
    assert_eq!(statuses, [202, 503, 503]);
    // Then the thread is gone.
    drop(checks);
    let statuses: Vec<u16> = (0..2).map(|_| post_check(address, &body).status).collect();
    assert_eq!(statuses, [503, 503]);

    let text = log.text();
    assert_eq!(
        text,
        "guard-local: dropped a SafeAgents check: the checks' queue is full\n\
         guard-local: dropped a SafeAgents check: the checks' thread has stopped\n"
    );
    assert_no_secret(&text);
    assert!(
        !text.contains("s-1") && !text.contains("exfiltration"),
        "{text}"
    );
    assert!(langfuse.asked().is_empty());
}

// A check joins its tool call's trace (slice 18b-3b).

const TOOL_TRACE: &str = "4bf92f3577b34da6a3ce929d0e0e4736";
const TOOL_SPAN: &str = "00f067aa0ba902b7";

/// All-zero ids, which OTLP defines as invalid.
const ZERO_TRACE: &str = "00000000000000000000000000000000";
const ZERO_SPAN: &str = "0000000000000000";

/// A batch of one span named `name`, as Claude Code exports it, for `toolu_1`, with these ids.
fn tool_traces(name: &str, trace_id: &str, span_id: &str) -> String {
    tool_traces_ending(name, trace_id, span_id, json!("1800000001500000000"))
}

/// `tool_traces`, with the span's `endTimeUnixNano` as `end`.
fn tool_traces_ending(name: &str, trace_id: &str, span_id: &str, end: serde_json::Value) -> String {
    json!({
        "resourceSpans": [{
            "resource": { "attributes": [attribute("service.name", "claude-code")] },
            "scopeSpans": [{
                "scope": { "name": "com.anthropic.claude_code.tracing" },
                "spans": [{
                    "traceId": trace_id,
                    "spanId": span_id,
                    "parentSpanId": "eee19b7ec3c1b174",
                    "name": name,
                    "kind": 1,
                    "startTimeUnixNano": "1800000000000000000",
                    "endTimeUnixNano": end,
                    "attributes": [
                        attribute("tool_name", "Bash"),
                        attribute("tool_use_id", "toolu_1"),
                        attribute(ORG_KEY, ORG_A),
                    ],
                }],
            }],
        }],
    })
    .to_string()
}

/// The `safeagents.check` span and the score Langfuse was sent, after the trace batch's forward.
fn the_check_sent(langfuse: &Stub) -> (serde_json::Value, serde_json::Value) {
    let asked = wait_for_asked(langfuse, 3);
    let lines: Vec<&str> = asked.iter().map(|asked| asked.line.as_str()).collect();
    assert_eq!(
        lines,
        [
            "POST /api/public/otel/v1/traces",
            "POST /api/public/otel/v1/traces",
            "POST /api/public/scores"
        ]
    );
    let span = asked[1].json()["resourceSpans"][0]["scopeSpans"][0]["spans"][0].clone();
    assert_eq!(span["name"], "safeagents.check", "{span}");
    (span, asked[2].json()[0].clone())
}

#[test]
fn a_check_whose_tool_span_the_relay_forwarded_first_is_sent_under_it_in_its_trace() {
    let (relay, langfuse) = relay_with_target(
        vec![
            answer(200, ACCEPTED.to_owned()),
            answer(200, ACCEPTED.to_owned()),
            answer(202, r#"{"message":"Accepted"}"#.to_owned()),
        ],
        test_waits(),
    );

    let forwarded = post_traces(
        relay.address,
        &tool_traces("claude_code.tool", TOOL_TRACE, TOOL_SPAN),
    );
    assert_eq!(forwarded.status, 200, "{forwarded:?}");
    let answered = post_check(relay.address, &check_body().to_string());
    assert_eq!(answered.status, 202, "{answered:?}");

    let (span, score) = the_check_sent(&langfuse);
    assert_eq!(span["traceId"], TOOL_TRACE, "{span}");
    assert_eq!(span["parentSpanId"], TOOL_SPAN, "{span}");
    assert_eq!(score["traceId"], TOOL_TRACE, "{score}");
    assert_eq!(score["observationId"], span["spanId"], "{score}");
    assert_eq!(score["dataType"], "CATEGORICAL", "{score}");
    assert_eq!(score["timestamp"], "2027-01-15T08:00:01.500Z", "{score}");
    assert_no_secret(&relay.log.text());
}

#[test]
fn a_tool_span_langfuse_refused_or_with_ids_or_an_end_time_that_arent_valid_isnt_kept() {
    let taken = || answer(200, ACCEPTED.to_owned());
    // (row, Langfuse's answer to the forward, the batch, the relay's answer to it)
    let rows = [
        (
            "Langfuse refused it",
            answer(500, "{}".to_owned()),
            tool_traces("claude_code.tool", TOOL_TRACE, TOOL_SPAN),
            502,
        ),
        (
            "uppercase hex ids",
            taken(),
            tool_traces(
                "claude_code.tool",
                &TOOL_TRACE.to_uppercase(),
                &TOOL_SPAN.to_uppercase(),
            ),
            200,
        ),
        (
            "base64 ids",
            taken(),
            tool_traces(
                "claude_code.tool",
                "S/kvNXezTaajzpKdDg5HNg==",
                "APBnqgupArc=",
            ),
            200,
        ),
        (
            "ids of the wrong length",
            taken(),
            tool_traces("claude_code.tool", TOOL_SPAN, TOOL_TRACE),
            200,
        ),
        (
            "the tool's execution span, not the tool span",
            taken(),
            tool_traces("claude_code.tool.execution", TOOL_TRACE, TOOL_SPAN),
            200,
        ),
        (
            "an all-zero traceId",
            taken(),
            tool_traces("claude_code.tool", ZERO_TRACE, TOOL_SPAN),
            200,
        ),
        (
            "an all-zero spanId",
            taken(),
            tool_traces("claude_code.tool", TOOL_TRACE, ZERO_SPAN),
            200,
        ),
        (
            "an end time of \"0\"",
            taken(),
            tool_traces_ending("claude_code.tool", TOOL_TRACE, TOOL_SPAN, json!("0")),
            200,
        ),
        (
            "an end time of 0",
            taken(),
            tool_traces_ending("claude_code.tool", TOOL_TRACE, TOOL_SPAN, json!(0)),
            200,
        ),
    ];
    for (row, forward, batch, status) in rows {
        let batch_trace = serde_json::from_str::<serde_json::Value>(&batch).unwrap()
            ["resourceSpans"][0]["scopeSpans"][0]["spans"][0]["traceId"]
            .clone();
        let (relay, langfuse) = relay_with_target(
            vec![
                forward,
                answer(200, ACCEPTED.to_owned()),
                answer(202, r#"{"message":"Accepted"}"#.to_owned()),
            ],
            test_waits(),
        );

        let forwarded = post_traces(relay.address, &batch);
        assert_eq!(forwarded.status, status, "{row}: {forwarded:?}");
        let answered = post_check(relay.address, &check_body().to_string());
        assert_eq!(answered.status, 202, "{row}: {answered:?}");

        // At its wait, on a trace of its own.
        let (span, score) = the_check_sent(&langfuse);
        assert!(span.get("parentSpanId").is_none(), "{row}: {span}");
        assert_ne!(
            span["traceId"].as_str().unwrap().to_ascii_lowercase(),
            TOOL_TRACE,
            "{row}"
        );
        assert_ne!(span["traceId"], batch_trace, "{row}: {span}");
        assert_eq!(score["traceId"], span["traceId"], "{row}");
        // At the time the relay took it, not at an unknown end time.
        assert_ne!(
            score["timestamp"], "1970-01-01T00:00:00.000Z",
            "{row}: {score}"
        );
    }
}

#[test]
fn a_full_queue_for_tool_spans_drops_them_and_the_forward_doesnt_wait_for_it() {
    let langfuse = Stub::start(vec![answer(200, ACCEPTED.to_owned())]);
    let held = HeldTarget::default();
    held.replace(Some(target()));
    // A checks thread with no room for tool spans: every handover of them finds it full.
    let (hand, _checks) = handover(1, 0);
    let relay = relay_for(&held, &langfuse, test_waits(), &SharedLog::default()).with_checks(hand);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || relay.serve(listener));

    let (answered, waited) = timed(|| {
        post_traces(
            address,
            &tool_traces("claude_code.tool", TOOL_TRACE, TOOL_SPAN),
        )
    });

    assert_eq!(answered.status, 200, "{answered:?}");
    assert!(waited < RELAY_WAIT, "the trace POST waited {waited:?}");
}

#[test]
fn tool_spans_waiting_for_the_checks_thread_never_turn_a_check_away() {
    let langfuse = Stub::start(vec![answer(200, ACCEPTED.to_owned())]);
    let held = HeldTarget::default();
    held.replace(Some(target()));
    // A checks thread with room for one check and one batch of tool spans, which reads nothing: the batch waits first.
    let (hand, _checks) = handover(1, 1);
    let relay = relay_for(&held, &langfuse, test_waits(), &SharedLog::default()).with_checks(hand);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || relay.serve(listener));

    let forwarded = post_traces(
        address,
        &tool_traces("claude_code.tool", TOOL_TRACE, TOOL_SPAN),
    );
    assert_eq!(forwarded.status, 200, "{forwarded:?}");
    let answered = post_check(address, &check_body().to_string());

    assert_eq!(answered.status, 202, "{answered:?}");
}

// Connections served at once (#1108): a slow connection holds only itself.

/// `call`'s result, and how long it took.
fn timed<T>(call: impl FnOnce() -> T) -> (T, Duration) {
    let started = Instant::now();
    let result = call();
    (result, started.elapsed())
}

/// `n` connections that send nothing, open until dropped. Connected in turn, so the relay takes them in that order.
fn idle_connections(address: SocketAddr, n: usize) -> Vec<TcpStream> {
    (0..n)
        .map(|_| TcpStream::connect(address).unwrap())
        .collect()
}

/// A trace POST, then a check POST, each answered as it should be within the hook's wait.
fn assert_a_trace_and_a_check_are_answered_at_once(address: SocketAddr, case: &str) {
    let (answered, waited) = timed(|| post_traces(address, &traces(None, None).to_string()));
    assert_eq!(answered.status, 200, "{case}: {answered:?}");
    assert!(
        waited < RELAY_WAIT,
        "{case}: the trace POST waited {waited:?}"
    );
    let (answered, waited) = timed(|| post_check(address, &check_body().to_string()));
    assert_eq!(answered.status, 202, "{case}: {answered:?}");
    assert!(
        waited < RELAY_WAIT,
        "{case}: the check POST waited {waited:?}"
    );
}

#[test]
fn idle_connections_dont_hold_up_a_trace_or_a_check_beside_them() {
    let waits = Waits {
        idle: Duration::from_secs(2),
        ..test_waits()
    };
    let (relay, _langfuse) = relay_with_target(vec![answer(200, ACCEPTED.to_owned())], waits);
    let _idle = idle_connections(relay.address, 4);

    assert_a_trace_and_a_check_are_answered_at_once(relay.address, "4 idle connections");
}

#[test]
fn a_trace_batch_waiting_on_a_slow_langfuse_doesnt_hold_up_a_check() {
    let waits = Waits {
        forward: Duration::from_secs(3),
        ..test_waits()
    };
    let (relay, langfuse) = relay_with_target(vec![Step::Stall(Duration::from_secs(5))], waits);
    let address = relay.address;
    let stalled = std::thread::spawn(move || post_traces(address, &traces(None, None).to_string()));
    // Its forward has reached Langfuse, which doesn't answer.
    assert_eq!(wait_for_asked(&langfuse, 1).len(), 1);

    let (answered, waited) = timed(|| post_check(address, &check_body().to_string()));
    assert_eq!(answered.status, 202, "{answered:?}");
    assert!(waited < RELAY_WAIT, "the check POST waited {waited:?}");

    let stalled = stalled.join().unwrap();
    assert_eq!(
        (stalled.status, stalled.body.as_str()),
        (502, "{}"),
        "{stalled:?}"
    );
}

#[test]
fn a_caller_that_never_reads_its_answer_doesnt_hold_up_a_check() {
    let (relay, langfuse) = relay_with_target(vec![answer(200, ACCEPTED.to_owned())], test_waits());
    let body = traces(None, None).to_string();
    // A whole trace POST, its answer never read: the connection stays open until the test ends.
    let mut unread = TcpStream::connect(relay.address).unwrap();
    unread
        .write_all(
            format!(
                "POST /v1/traces HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                relay.address,
                body.len()
            )
            .as_bytes(),
        )
        .unwrap();
    assert_eq!(wait_for_asked(&langfuse, 1).len(), 1);

    let (answered, waited) = timed(|| post_check(relay.address, &check_body().to_string()));
    assert_eq!(answered.status, 202, "{answered:?}");
    assert!(waited < RELAY_WAIT, "the check POST waited {waited:?}");
    drop(unread);
}

/// What the relay sent back on `stream` before it closed: empty when it closed unanswered, with an end of file or a
/// reset.
fn said_on(mut stream: TcpStream) -> String {
    stream
        .set_read_timeout(Some(crate::test_support::TEST_WAIT))
        .unwrap();
    let mut said = Vec::new();
    let _ = stream.read_to_end(&mut said);
    String::from_utf8_lossy(&said).into_owned()
}

/// A trace POST on a fresh connection, sent again each time the relay closes it unanswered, until it's answered or
/// `TEST_WAIT` passes. Gives back the answer.
fn post_traces_until_answered(address: SocketAddr) -> String {
    let body = traces(None, None).to_string();
    let request = format!(
        "POST /v1/traces HTTP/1.1\r\nHost: {address}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    let until = Instant::now() + crate::test_support::TEST_WAIT;
    loop {
        let mut stream = TcpStream::connect(address).unwrap();
        // A connection the relay already closed may refuse the write: it's sent again.
        let _ = stream.write_all(request.as_bytes());
        let said = said_on(stream);
        if !said.is_empty() || Instant::now() > until {
            return said;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_connection_over_the_cap_is_closed_unanswered_at_once_and_logged_once() {
    // Long enough that the idle connections are still open when the extra ones come.
    let waits = Waits {
        idle: Duration::from_secs(10),
        total: Duration::from_secs(20),
        ..test_waits()
    };
    let (relay, _langfuse) = relay_with_target(vec![answer(200, ACCEPTED.to_owned())], waits);
    let mut idle = idle_connections(relay.address, MAX_CONNECTIONS);

    for extra in 1..=2 {
        let over = TcpStream::connect(relay.address).unwrap();
        let (said, waited) = timed(|| said_on(over));
        assert!(said.is_empty(), "extra connection {extra}: {said:?}");
        assert!(
            waited < waits.idle / 4,
            "extra connection {extra} was held {waited:?}"
        );
    }
    let line = format!(
        "guard-local: the trace relay is already serving {MAX_CONNECTIONS} connections, so it closed one unanswered\n"
    );
    assert_eq!(relay.log.text(), line);

    // One idle connection closes, which frees its place.
    drop(idle.pop());
    let answered = post_traces_until_answered(relay.address);
    assert!(answered.starts_with("HTTP/1.1 200 "), "{answered:?}");
    assert_eq!(relay.log.text(), line);
}

#[test]
fn a_connection_whose_thread_wont_start_is_closed_unanswered_and_logged_once() {
    let langfuse = Stub::start(vec![answer(200, ACCEPTED.to_owned())]);
    let held = HeldTarget::default();
    held.replace(Some(target()));
    let log = SharedLog::default();
    let relay = relay_for(&held, &langfuse, test_waits(), &log);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    // The first two connections' threads won't start; the next ones' do.
    std::thread::spawn(move || {
        let tried = AtomicUsize::new(0);
        relay.serve_with(listener, &|work| {
            if tried.fetch_add(1, Ordering::SeqCst) < 2 {
                return Err(io::Error::other("no threads left"));
            }
            std::thread::Builder::new().spawn(work).map(drop)
        });
    });
    let body = traces(None, None).to_string();

    for refused in 1..=2 {
        let mut stream = TcpStream::connect(address).unwrap();
        let _ = stream.write_all(
            format!(
                "POST /v1/traces HTTP/1.1\r\nHost: {address}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .as_bytes(),
        );
        let said = said_on(stream);
        assert!(said.is_empty(), "connection {refused}: {said:?}");
    }
    assert_eq!(
        log.text(),
        "guard-local: couldn't start a thread for a trace relay connection: no threads left\n"
    );

    let answered = post_traces(address, &body);
    assert_eq!(answered.status, 200, "{answered:?}");
    assert_eq!(langfuse.asked().len(), 1);
}

#[test]
fn trace_bodies_are_parsed_one_at_a_time_and_a_check_doesnt_wait_for_one() {
    // The trace's forward, and what the checks thread sends for the check, in either order.
    let langfuse = Stub::start((0..4).map(|_| answer(200, ACCEPTED.to_owned())).collect());
    let held = HeldTarget::default();
    held.replace(Some(target()));
    let log = SharedLog::default();
    let checks = crate::langfuse::checks::Checks::new(
        held.clone(),
        Some(langfuse.url.to_string()),
        test_waits().forward,
        Box::new(log.clone()),
    )
    .start()
    .unwrap();
    let relay = Arc::new(relay_for(&held, &langfuse, test_waits(), &log).with_checks(checks));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let serving = Arc::clone(&relay);
    std::thread::spawn(move || {
        serving.serve_shared(listener, &|work| {
            std::thread::Builder::new().spawn(work).map(drop)
        });
    });

    // Another connection's trace body is being parsed.
    let parsing = lock(&relay.parsing);
    let waiting = std::thread::spawn(move || post_traces(address, &traces(None, None).to_string()));
    std::thread::sleep(Duration::from_millis(500));
    assert!(
        !waiting.is_finished(),
        "a trace body was parsed beside another"
    );

    let (answered, waited) = timed(|| post_check(address, &check_body().to_string()));
    assert_eq!(answered.status, 202, "{answered:?}");
    assert!(waited < RELAY_WAIT, "the check POST waited {waited:?}");
    assert!(!waiting.is_finished());

    drop(parsing);
    let answered = waiting.join().unwrap();
    assert_eq!(answered.status, 200, "{answered:?}");
}

#[test]
fn two_failures_with_one_cause_at_once_still_log_one_line() {
    let unauthorized = || answer(401, "{}".to_owned());
    // (row, Langfuse's two answers, the wait, the line)
    let rows = [
        (
            "a 401",
            vec![unauthorized(), unauthorized()],
            test_waits(),
            "it answered 401 Unauthorized",
        ),
        (
            "no answer in time",
            vec![
                Step::Stall(Duration::from_secs(2)),
                Step::Stall(Duration::from_secs(2)),
            ],
            Waits {
                forward: Duration::from_millis(300),
                ..test_waits()
            },
            "it didn't answer within 300 ms",
        ),
    ];
    for (row, steps, waits, line) in rows {
        let (relay, langfuse) = relay_with_target(steps, waits);
        let body = traces(None, None).to_string();
        let posts: Vec<_> = (0..2)
            .map(|_| {
                let (address, body) = (relay.address, body.clone());
                std::thread::spawn(move || post_traces(address, &body))
            })
            .collect();
        for post in posts {
            let answered = post.join().unwrap();
            assert_eq!(
                (answered.status, answered.body.as_str()),
                (502, "{}"),
                "{row}: {answered:?}"
            );
        }
        assert_eq!(
            relay.log.text(),
            format!("guard-local: couldn't relay traces to Langfuse: {line}\n"),
            "{row}"
        );
        drop(langfuse);
    }
}
