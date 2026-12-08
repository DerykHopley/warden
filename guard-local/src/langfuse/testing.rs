//! Helpers the round's tests and the relay's share: the test target, a captured log, a relay on a spare port with a
//! `Stub` as Langfuse, and a raw HTTP caller.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

use super::checks::Checks;
use super::relay::{Relay, Waits};
use super::{HeldTarget, LangfuseTarget};
use crate::device_api::DeviceLangfuseTarget;
use crate::test_support::TEST_WAIT;
use crate::test_support::warden_stub::{Asked, Stub};

pub const HOST: &str = "https://langfuse.example.test";
pub const PUBLIC_KEY: &str = "pk-lf-test-public";
pub const SECRET_KEY: &str = "sk-lf-test-secret";
/// `Basic` and base64 of `pk-lf-test-public:sk-lf-test-secret`.
pub const BASIC: &str = "Basic cGstbGYtdGVzdC1wdWJsaWM6c2stbGYtdGVzdC1zZWNyZXQ=";
pub const TOKEN: &str = "wdt_secret_device_token";

/// The profile answer's target, as Warden sends it.
pub fn device_target(host: &str, public_key: &str, secret_key: &str) -> DeviceLangfuseTarget {
    DeviceLangfuseTarget {
        host: host.try_into().unwrap(),
        public_key: public_key.try_into().unwrap(),
        secret_key: secret_key.try_into().unwrap(),
    }
}

/// The test target, as the service holds it.
pub fn target() -> LangfuseTarget {
    device_target(HOST, PUBLIC_KEY, SECRET_KEY).into()
}

/// A log the relay's thread and the test both hold.
#[derive(Clone, Default)]
pub struct SharedLog(Arc<Mutex<Vec<u8>>>);

impl SharedLog {
    pub fn text(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }
}

impl Write for SharedLog {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Waits short enough for a test, long enough for a loaded machine.
pub fn test_waits() -> Waits {
    Waits {
        forward: Duration::from_secs(10),
        idle: Duration::from_secs(2),
        total: Duration::from_secs(10),
    }
}

/// A relay serving on a spare port of 127.0.0.1, sending to `langfuse` in place of the target's host.
pub struct RunningRelay {
    pub address: SocketAddr,
    pub log: SharedLog,
    /// The target it sends with.
    pub held: HeldTarget,
}

/// A relay for `langfuse`, built the way the service builds one.
pub fn relay_for(held: &HeldTarget, langfuse: &Stub, waits: Waits, log: &SharedLog) -> Relay {
    Relay::new(
        held.clone(),
        Some(langfuse.url.to_string()),
        waits,
        Box::new(log.clone()),
    )
}

/// How long a test's checks thread waits for a check's tool span: short, so a check whose span never comes reaches
/// the stub soon.
pub const TEST_CHECK_WAIT: Duration = Duration::from_millis(500);

/// A relay for `langfuse`, with its checks thread sending there too on `TEST_CHECK_WAIT`, serving on a spare port of
/// 127.0.0.1.
pub fn start_relay(held: &HeldTarget, langfuse: &Stub, waits: Waits) -> RunningRelay {
    let log = SharedLog::default();
    let checks = Checks::new(
        held.clone(),
        Some(langfuse.url.to_string()),
        waits.forward,
        Box::new(log.clone()),
    )
    .with_check_wait(TEST_CHECK_WAIT)
    .start()
    .unwrap();
    let relay = relay_for(held, langfuse, waits, &log).with_checks(checks);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || relay.serve(listener));
    RunningRelay {
        address,
        log,
        held: held.clone(),
    }
}

/// The relay's answer: its status and its body.
#[derive(Debug)]
pub struct Answered {
    pub status: u16,
    pub text: String,
    pub body: String,
}

/// Sends `request` as it is on a fresh connection, and reads the answer to the end.
pub fn send(address: SocketAddr, request: &[u8]) -> Answered {
    let mut stream = TcpStream::connect(address).unwrap();
    stream.set_read_timeout(Some(TEST_WAIT)).unwrap();
    stream.write_all(request).unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).unwrap();
    let text = String::from_utf8(answer).unwrap();
    let status = text
        .split(' ')
        .nth(1)
        .and_then(|status| status.parse().ok())
        .unwrap_or_else(|| panic!("no status in the answer {text:?}"));
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, body)| body.to_owned())
        .unwrap_or_default();
    Answered { status, text, body }
}

/// POSTs `body` to `/v1/traces` as JSON with a `Content-Length`.
pub fn post_traces(address: SocketAddr, body: &str) -> Answered {
    send(
        address,
        format!(
            "POST /v1/traces HTTP/1.1\r\nHost: {address}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .as_bytes(),
    )
}

/// POSTs `body` to `/v1/safeagents-checks` as JSON with a `Content-Length`.
pub fn post_check(address: SocketAddr, body: &str) -> Answered {
    send(
        address,
        format!(
            "POST /v1/safeagents-checks HTTP/1.1\r\nHost: {address}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .as_bytes(),
    )
}

/// Waits until `langfuse` was sent `n` requests, up to `TEST_WAIT`, and gives back what it was sent.
pub fn wait_for_asked(langfuse: &Stub, n: usize) -> Vec<Asked> {
    let until = std::time::Instant::now() + TEST_WAIT;
    loop {
        let asked = langfuse.asked();
        if asked.len() >= n || std::time::Instant::now() > until {
            return asked;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// One span with these attributes, under a resource with these.
pub fn traces(resource: Option<Value>, span: Option<Value>) -> Value {
    let mut span_json = json!({
        "traceId": "5b8efff798038103d269b633813fc60c",
        "spanId": "eee19b7ec3c1b174",
        "name": "claude_code.interaction",
        "kind": 1,
        "startTimeUnixNano": "1544712660000000000",
        "endTimeUnixNano": "1544712661000000000",
    });
    if let Some(attributes) = span {
        span_json["attributes"] = attributes;
    }
    let mut resource_span = json!({
        "scopeSpans": [{ "scope": { "name": "com.anthropic.claude_code" }, "spans": [span_json] }],
    });
    if let Some(attributes) = resource {
        resource_span["resource"] = json!({ "attributes": attributes });
    }
    json!({ "resourceSpans": [resource_span] })
}

/// One string attribute.
pub fn attribute(key: &str, value: &str) -> Value {
    json!({ "key": key, "value": { "stringValue": value } })
}

/// A `langfuse.trace.tags` attribute holding these tags.
pub fn tags(tags: &[&str]) -> Value {
    let values: Vec<Value> = tags
        .iter()
        .map(|tag| json!({ "stringValue": tag }))
        .collect();
    json!({ "key": "langfuse.trace.tags", "value": { "arrayValue": { "values": values } } })
}

/// Fails when `text` holds either key half or the Device token.
pub fn assert_no_secret(text: &str) {
    for secret in ["pk-lf-", "sk-lf-", TOKEN] {
        assert!(!text.contains(secret), "{secret} in {text:?}");
    }
}
