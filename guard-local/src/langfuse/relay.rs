//! The local trace relay: `POST http://127.0.0.1:RELAY_PORT/v1/traces` takes OTLP/HTTP JSON, adds each span's org tag,
//! and forwards it to the company's Langfuse with the target the service holds.
//!
//! One request at a time, on a blocking thread of its own. It forwards nothing while no target is held, and passes
//! back none of Langfuse's answer: `200 {}`, `502 {}`, or its own refusal. Neither the key nor the body goes in a log
//! line or an answer.

use std::io::{self, BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::time::Duration;

use serde_json::{Map, Value};

use super::{HeldTarget, LangfuseTarget, OTEL_TRACES_PATH, langfuse_host_from, say};

/// The path Claude Code and the hook post traces to: OTLP/HTTP's default.
pub const TRACES_PATH: &str = "/v1/traces";

/// The largest body the relay reads, after any chunked framing.
pub const MAX_BODY: usize = 4 * 1024 * 1024;

/// The largest request line and headers the relay reads.
const MAX_HEAD: usize = 64 * 1024;

/// The trace attribute Langfuse reads tags from: a string array.
pub const TAGS_KEY: &str = "langfuse.trace.tags";

/// The span and resource attribute Claude Code sets to the signed-in organization's UUID.
pub const ORG_KEY: &str = "organization.id";

/// How long the relay waits.
#[derive(Debug, Clone, Copy)]
pub struct Waits {
    /// For Langfuse's whole answer to a forward.
    pub forward: Duration,
    /// For each read from, or write to, the caller: a request that sends nothing for this long is closed.
    pub idle: Duration,
}

impl Default for Waits {
    fn default() -> Waits {
        Waits {
            forward: Duration::from_secs(10),
            idle: Duration::from_secs(5),
        }
    }
}

/// The relay, before its port is bound: the service tries the bind at each Langfuse round until it holds the port.
pub struct RelayListen {
    address: SocketAddr,
    relay: Option<Relay>,
    last_said: Option<String>,
}

impl RelayListen {
    pub fn new(address: SocketAddr, relay: Relay) -> RelayListen {
        RelayListen {
            address,
            relay: Some(relay),
            last_said: None,
        }
    }

    /// Binds the address and starts the relay's thread, and says whether it's done (`true`), or should be tried again
    /// at the next round. A bind that fails for the same reason as last time adds no log line.
    pub fn try_start(&mut self, log: &mut dyn Write) -> bool {
        match TcpListener::bind(self.address) {
            Ok(listener) => {
                let Some(relay) = self.relay.take() else {
                    return true;
                };
                let started = std::thread::Builder::new()
                    .name("langfuse-relay".to_owned())
                    .spawn(move || relay.serve(listener));
                match started {
                    Ok(_) => say(log, &format!("relaying traces on {}", self.address)),
                    Err(error) => say(
                        log,
                        &format!(
                            "couldn't start the trace relay, so traces aren't relayed: {error}"
                        ),
                    ),
                }
                true
            }
            Err(error) => {
                let why = if error.kind() == ErrorKind::AddrInUse {
                    format!(
                        "port {} is already in use by another program, so traces aren't relayed",
                        self.address.port()
                    )
                } else {
                    format!(
                        "couldn't listen on {}, so traces aren't relayed: {error}",
                        self.address
                    )
                };
                if self.last_said.as_deref() != Some(why.as_str()) {
                    say(log, &why);
                    self.last_said = Some(why);
                }
                false
            }
        }
    }
}

/// What the relay sends with, and where it logs.
pub struct Relay {
    held: HeldTarget,
    test_host: Option<String>,
    waits: Waits,
    client: Option<Result<reqwest::blocking::Client, String>>,
    last_failure: Option<String>,
    log: Box<dyn Write + Send>,
}

impl Relay {
    /// A relay that sends with the target in `held`, to `test_host` instead of the target's host in a debug build
    /// when it's set.
    pub fn new(
        held: HeldTarget,
        test_host: Option<String>,
        waits: Waits,
        log: Box<dyn Write + Send>,
    ) -> Relay {
        Relay {
            held,
            test_host,
            waits,
            client: None,
            last_failure: None,
            log,
        }
    }

    /// Answers each connection on `listener` in turn, for as long as the process runs.
    pub fn serve(mut self, listener: TcpListener) {
        loop {
            match listener.accept() {
                Ok((stream, _)) => self.handle(stream),
                // A failed accept (too many open files, say) is tried again shortly, not in a tight loop.
                Err(_) => std::thread::sleep(Duration::from_millis(100)),
            }
        }
    }

    /// Reads one request from `stream`, answers it, and closes the connection.
    fn handle(&mut self, stream: TcpStream) {
        let _ = stream.set_read_timeout(Some(self.waits.idle));
        let _ = stream.set_write_timeout(Some(self.waits.idle));
        let mut reader = BufReader::new(&stream);
        let Some(answer) = self.answer(&mut reader) else {
            return; // the caller stopped sending, or closed: no one to answer
        };
        let drain = answer.drain;
        let _ = (&stream).write_all(answer.to_http().as_bytes());
        let _ = stream.shutdown(Shutdown::Write);
        if drain {
            // An unread request body would turn the close into a reset, which can lose the answer just sent.
            let _ = io::copy(&mut reader.take(MAX_BODY as u64), &mut io::sink());
        }
    }

    /// The answer to the request on `reader`, or `None` when it closes or stalls before it's whole.
    fn answer(&mut self, reader: &mut impl BufRead) -> Option<Answer> {
        let head = match read_head(reader) {
            Ok(head) => head,
            Err(HeadError::Closed) => return None,
            Err(HeadError::Bad) => return Some(Answer::refusal(400)),
        };
        if head.method != "POST" || head.path() != TRACES_PATH {
            return Some(Answer::refusal(404));
        }
        if !head.is_json() {
            return Some(Answer::refusal(415));
        }
        let framing = match head.framing() {
            Ok(framing) => framing,
            Err(status) => return Some(Answer::refusal(status)),
        };
        if let Framing::Length(length) = framing
            && length > MAX_BODY
        {
            return Some(Answer::refused_unread(413));
        }
        let body = match read_body(reader, framing) {
            Ok(body) => body,
            Err(BodyError::TooLarge) => return Some(Answer::refused_unread(413)),
            Err(BodyError::Bad) => return Some(Answer::refused_unread(400)),
            Err(BodyError::Stopped) => return None,
        };
        let Ok(mut traces) = serde_json::from_slice::<Value>(&body) else {
            return Some(Answer::read(400, "{}"));
        };
        let Ok(tagged) = tag_orgs(&mut traces) else {
            return Some(Answer::read(400, "{}"));
        };
        let Some(target) = self.held.get() else {
            return Some(Answer::read(403, NO_TARGET));
        };
        let body = if tagged {
            serde_json::to_vec(&traces).unwrap_or(body)
        } else {
            body
        };
        Some(self.forward(&target, body))
    }

    /// Sends `body` to the target's Langfuse, and gives back `200 {}` when it took it, else `502 {}`.
    fn forward(&mut self, target: &LangfuseTarget, body: Vec<u8>) -> Answer {
        let url = format!(
            "{}{OTEL_TRACES_PATH}",
            langfuse_host_from(target.host(), self.test_host.clone())
        );
        let forward = self.waits.forward;
        let client = self.client.get_or_insert_with(|| {
            reqwest::blocking::Client::builder()
                .timeout(forward)
                // The key goes to the target's host alone.
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|_| "Guard Local couldn't make an HTTP client".to_owned())
        });
        let sent = match client {
            Ok(client) => client
                .post(url)
                .basic_auth(&target.public_key, Some(&target.secret_key))
                .header("x-langfuse-ingestion-version", "4")
                .header("content-type", "application/json")
                .body(body)
                .send()
                .map_err(|error| failure_kind(&error, forward)),
            Err(why) => Err(why.clone()),
        };
        let failure = match sent {
            Ok(answer) if answer.status().is_success() => None,
            Ok(answer) => Some(format!("it answered {}", answer.status())),
            Err(why) => Some(why),
        };
        match failure {
            None => {
                self.last_failure = None;
                Answer::read(200, "{}")
            }
            Some(why) => {
                if self.last_failure.as_deref() != Some(why.as_str()) {
                    say(
                        &mut self.log,
                        &format!("couldn't relay traces to Langfuse: {why}"),
                    );
                    self.last_failure = Some(why);
                }
                Answer::read(502, "{}")
            }
        }
    }
}

/// The relay's answer when it holds no target.
pub const NO_TARGET: &str = r#"{"error":"no_langfuse_target"}"#;

/// Why a forward got no answer, by kind alone: the error's own text could name more than the kind.
fn failure_kind(error: &reqwest::Error, wait: Duration) -> String {
    if error.is_timeout() {
        format!("it didn't answer within {}", seconds(wait))
    } else if error.is_connect() {
        "Guard Local couldn't connect to it".to_owned()
    } else if error.is_redirect() {
        "it answered with a redirect, which the relay doesn't follow".to_owned()
    } else {
        "the request failed before Langfuse answered".to_owned()
    }
}

fn seconds(wait: Duration) -> String {
    if wait.subsec_millis() == 0 {
        format!("{} s", wait.as_secs())
    } else {
        format!("{} ms", wait.as_millis())
    }
}

/// One answer to the caller: always JSON, always closing the connection.
struct Answer {
    status: u16,
    body: &'static str,
    /// Whether the request's body may be left unread, to be read and thrown away after the answer.
    drain: bool,
}

impl Answer {
    /// Refused from the head, with the body still unread.
    fn refusal(status: u16) -> Answer {
        Answer {
            status,
            body: "{}",
            drain: true,
        }
    }

    /// Refused partway through the body, which isn't read any further.
    fn refused_unread(status: u16) -> Answer {
        Answer {
            status,
            body: "{}",
            drain: false,
        }
    }

    /// Answered after the whole request was read.
    fn read(status: u16, body: &'static str) -> Answer {
        Answer {
            status,
            body,
            drain: false,
        }
    }

    fn to_http(&self) -> String {
        let reason = reqwest::StatusCode::from_u16(self.status)
            .ok()
            .and_then(|code| code.canonical_reason())
            .unwrap_or("");
        format!(
            "HTTP/1.1 {} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            self.status,
            self.body.len(),
            self.body
        )
    }
}

/// A request's line and headers, header names lower-cased.
struct Head {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
}

enum HeadError {
    /// Closed or stalled before the head was whole.
    Closed,
    /// A head that isn't HTTP/1.1, or is over `MAX_HEAD`.
    Bad,
}

/// How the request's body is framed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Framing {
    Length(usize),
    Chunked,
}

impl Head {
    fn values<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a str> + 'a {
        self.headers
            .iter()
            .filter(move |(found, _)| found == name)
            .map(|(_, value)| value.as_str())
    }

    fn path(&self) -> &str {
        self.target.split('?').next().unwrap_or_default()
    }

    /// A JSON `Content-Type`, and no `Content-Encoding` but `identity`.
    fn is_json(&self) -> bool {
        let mut types = self.values("content-type");
        let json = match (types.next(), types.next()) {
            (Some(media), None) => media
                .split(';')
                .next()
                .is_some_and(|media| media.trim().eq_ignore_ascii_case("application/json")),
            _ => false,
        };
        let identity = self
            .values("content-encoding")
            .flat_map(|value| value.split(','))
            .map(str::trim)
            .all(|coding| coding.is_empty() || coding.eq_ignore_ascii_case("identity"));
        json && identity
    }

    /// The body's framing, or `400` for one that's ambiguous or unknown.
    fn framing(&self) -> Result<Framing, u16> {
        let codings: Vec<String> = self
            .values("transfer-encoding")
            .flat_map(|value| value.split(','))
            .map(|coding| coding.trim().to_ascii_lowercase())
            .filter(|coding| !coding.is_empty())
            .collect();
        let mut lengths = self.values("content-length").map(str::trim);
        let length = lengths.next();
        if lengths.any(|other| Some(other) != length) {
            return Err(400);
        }
        match (codings.as_slice(), length) {
            ([], None) => Ok(Framing::Length(0)),
            ([], Some(length))
                if !length.is_empty() && length.bytes().all(|b| b.is_ascii_digit()) =>
            {
                // A length too large for a usize is over the limit too.
                Ok(Framing::Length(length.parse().unwrap_or(usize::MAX)))
            }
            ([only], None) if only == "chunked" => Ok(Framing::Chunked),
            _ => Err(400),
        }
    }
}

/// Reads one line ending in `\n`, of at most `limit` bytes. `Ok(None)` when it closes or stalls first.
fn read_line(reader: &mut impl BufRead, limit: usize) -> Result<Option<String>, HeadError> {
    let mut line = Vec::new();
    match Read::take(&mut *reader, limit as u64 + 1).read_until(b'\n', &mut line) {
        Ok(_) if line.last() == Some(&b'\n') => {}
        Ok(_) if line.len() > limit => return Err(HeadError::Bad),
        Ok(_) | Err(_) => return Ok(None),
    }
    if line.len() > limit {
        return Err(HeadError::Bad);
    }
    let line = String::from_utf8(line).map_err(|_| HeadError::Bad)?;
    Ok(Some(line.trim_end_matches(['\r', '\n']).to_owned()))
}

fn read_head(reader: &mut impl BufRead) -> Result<Head, HeadError> {
    let mut left = MAX_HEAD;
    let mut next = |reader: &mut _| -> Result<String, HeadError> {
        let line = read_line(reader, left)?.ok_or(HeadError::Closed)?;
        left = left.saturating_sub(line.len() + 2);
        Ok(line)
    };
    let line = next(reader)?;
    let mut parts = line.split(' ');
    let (Some(method), Some(target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(HeadError::Bad);
    };
    if !version.starts_with("HTTP/1.") {
        return Err(HeadError::Bad);
    }
    let (method, target) = (method.to_owned(), target.to_owned());
    let mut headers = Vec::new();
    loop {
        let line = next(reader)?;
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err(HeadError::Bad);
        };
        headers.push((name.trim().to_ascii_lowercase(), value.trim().to_owned()));
    }
    Ok(Head {
        method,
        target,
        headers,
    })
}

#[derive(Debug, PartialEq, Eq)]
enum BodyError {
    /// Over `MAX_BODY`.
    TooLarge,
    /// A chunked framing that doesn't parse.
    Bad,
    /// The caller stopped sending, or closed, before the body was whole.
    Stopped,
}

fn read_body(reader: &mut impl BufRead, framing: Framing) -> Result<Vec<u8>, BodyError> {
    match framing {
        Framing::Length(length) => {
            let mut body = vec![0; length];
            reader
                .read_exact(&mut body)
                .map_err(|_| BodyError::Stopped)?;
            Ok(body)
        }
        Framing::Chunked => read_chunked(reader, MAX_BODY),
    }
}

/// A chunked body, refused as soon as its chunks pass `limit` bytes together.
fn read_chunked(reader: &mut impl BufRead, limit: usize) -> Result<Vec<u8>, BodyError> {
    let mut body = Vec::new();
    loop {
        let line = match read_line(reader, 1024) {
            Ok(Some(line)) => line,
            Ok(None) => return Err(BodyError::Stopped),
            Err(_) => return Err(BodyError::Bad),
        };
        let size = line.split(';').next().unwrap_or_default().trim();
        let size = usize::from_str_radix(size, 16).map_err(|_| BodyError::Bad)?;
        if size == 0 {
            // Trailers, if any, then the blank line that ends the body.
            loop {
                match read_line(reader, MAX_HEAD) {
                    Ok(Some(line)) if line.is_empty() => return Ok(body),
                    Ok(Some(_)) => {}
                    Ok(None) => return Err(BodyError::Stopped),
                    Err(_) => return Err(BodyError::Bad),
                }
            }
        }
        if size > limit - body.len() {
            return Err(BodyError::TooLarge);
        }
        let start = body.len();
        body.resize(start + size, 0);
        reader
            .read_exact(&mut body[start..])
            .map_err(|_| BodyError::Stopped)?;
        let mut end = [0; 2];
        reader
            .read_exact(&mut end)
            .map_err(|_| BodyError::Stopped)?;
        if &end != b"\r\n" {
            return Err(BodyError::Bad);
        }
    }
}

/// The body isn't an `ExportTraceServiceRequest`'s shape.
#[derive(Debug, PartialEq, Eq)]
pub struct NotOtlp;

/// Tags each span whose own attributes, or whose resource's, hold an `organization.id` UUID with
/// `anthropic-org:<uuid>` in `langfuse.trace.tags`. Says whether it tagged any, and changes nothing else.
pub fn tag_orgs(traces: &mut Value) -> Result<bool, NotOtlp> {
    let resource_spans = traces
        .as_object_mut()
        .ok_or(NotOtlp)?
        .get_mut("resourceSpans")
        .ok_or(NotOtlp)?
        .as_array_mut()
        .ok_or(NotOtlp)?;
    let mut tagged = false;
    for resource_span in resource_spans {
        let resource_span = resource_span.as_object_mut().ok_or(NotOtlp)?;
        let resource_org = match resource_span.get("resource") {
            None => None,
            Some(resource) => {
                let resource = resource.as_object().ok_or(NotOtlp)?;
                org_in(resource.get("attributes"))?
            }
        };
        let Some(scope_spans) = resource_span.get_mut("scopeSpans") else {
            continue;
        };
        for scope_span in scope_spans.as_array_mut().ok_or(NotOtlp)? {
            let scope_span = scope_span.as_object_mut().ok_or(NotOtlp)?;
            let Some(spans) = scope_span.get_mut("spans") else {
                continue;
            };
            for span in spans.as_array_mut().ok_or(NotOtlp)? {
                let span = span.as_object_mut().ok_or(NotOtlp)?;
                let org = org_in(span.get("attributes"))?.or_else(|| resource_org.clone());
                if let Some(org) = org {
                    tagged |= add_tag(span, &format!("anthropic-org:{org}"))?;
                }
            }
        }
    }
    Ok(tagged)
}

/// The lower-cased UUID in `organization.id` among `attributes`, if it holds one.
fn org_in(attributes: Option<&Value>) -> Result<Option<String>, NotOtlp> {
    let Some(attributes) = attributes else {
        return Ok(None);
    };
    let attributes = attributes.as_array().ok_or(NotOtlp)?;
    Ok(attributes
        .iter()
        .find(|attribute| attribute.get("key").and_then(Value::as_str) == Some(ORG_KEY))
        .and_then(|attribute| attribute.pointer("/value/stringValue"))
        .and_then(Value::as_str)
        .filter(|value| is_uuid(value))
        .map(str::to_ascii_lowercase))
}

/// 8-4-4-4-12 hex digits.
fn is_uuid(value: &str) -> bool {
    let groups: Vec<&str> = value.split('-').collect();
    groups.len() == 5
        && groups.iter().zip([8, 4, 4, 4, 12]).all(|(group, length)| {
            group.len() == length && group.bytes().all(|b| b.is_ascii_hexdigit())
        })
}

/// Adds `tag` to the span's `langfuse.trace.tags` string array, making the attribute when it has none. Leaves a tags
/// attribute that isn't an array, or a tag already there, as it is. Says whether it changed the span.
fn add_tag(span: &mut Map<String, Value>, tag: &str) -> Result<bool, NotOtlp> {
    let attributes = span
        .entry("attributes")
        .or_insert_with(|| Value::Array(Vec::new()))
        .as_array_mut()
        .ok_or(NotOtlp)?;
    let tag_value = serde_json::json!({ "stringValue": tag });
    let existing = attributes
        .iter_mut()
        .find(|attribute| attribute.get("key").and_then(Value::as_str) == Some(TAGS_KEY));
    match existing {
        None => {
            attributes.push(serde_json::json!({
                "key": TAGS_KEY,
                "value": { "arrayValue": { "values": [tag_value] } },
            }));
            Ok(true)
        }
        Some(attribute) => {
            let Some(values) = attribute
                .pointer_mut("/value/arrayValue")
                .and_then(Value::as_object_mut)
                .map(|array| {
                    array
                        .entry("values")
                        .or_insert_with(|| Value::Array(Vec::new()))
                })
                .and_then(Value::as_array_mut)
            else {
                return Ok(false);
            };
            if values.contains(&tag_value) {
                return Ok(false);
            }
            values.push(tag_value);
            Ok(true)
        }
    }
}

#[cfg(test)]
mod tests;
