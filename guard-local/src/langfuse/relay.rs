//! The local trace relay: `POST http://127.0.0.1:RELAY_PORT/v1/traces` takes OTLP/HTTP JSON, adds each span's org tag,
//! and forwards it to the company's Langfuse with the target the service holds. `POST .../v1/safeagents-checks` takes
//! one SafeAgents check from the hook, answers `202` at once, and hands it to the checks thread (`checks`). While
//! parsing a trace body it also reads each `claude_code.tool` span's `tool_use_id` and ids, and hands them to the checks
//! thread once Langfuse took the forward, so a check can sit under its tool call; the handover never waits.
//!
//! Each connection takes one request, on a blocking thread of its own, up to `MAX_CONNECTIONS` at once, and is read
//! within its own deadline: a connection that's idle, sends slowly, waits on a slow Langfuse or doesn't read its
//! answer holds only itself. One accepted while `MAX_CONNECTIONS` are served is closed at once, unanswered
//! (docs/threat-model.md, GL17). A trace body, once read whole, is parsed and tagged by one connection at a time, so
//! however many are served, only one body's parsed form is in memory. It answers only a request whose `Host` is its own address, so a web page can't reach
//! it through DNS rebinding. It forwards nothing while no target is held, and passes back none of Langfuse's answer:
//! `200 {}`, `502 {}`, or its own refusal. Neither the key nor the body goes in a log line or an answer.

use std::io::{self, BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};

use super::checks::{Hand, PostedCheck, Received, Refused, ToolSpan};
use super::{HeldTarget, LangfuseTarget, OTEL_TRACES_PATH, langfuse_host_from, say};

/// The path Claude Code and the hook post traces to: OTLP/HTTP's default.
pub const TRACES_PATH: &str = "/v1/traces";

/// The path the hook posts each SafeAgents check to, as a `checks::PostedCheck`.
pub const CHECKS_PATH: &str = "/v1/safeagents-checks";

/// The largest body the relay reads, after any chunked framing.
pub const MAX_BODY: usize = 4 * 1024 * 1024;

/// The largest request line and headers the relay reads.
const MAX_HEAD: usize = 64 * 1024;

/// The most connections the relay serves at once, each on a thread of its own: well above what a few Claude Code
/// sessions and their hooks open together.
pub const MAX_CONNECTIONS: usize = 16;

/// The most a chunked body's framing (its chunk-size lines and trailers, together) may take, on top of `MAX_BODY`.
const MAX_FRAMING: usize = MAX_HEAD;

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
    /// For everything the relay reads from one connection, from when it's accepted: a caller that sends too slowly
    /// is closed, however steadily it sends.
    pub total: Duration,
}

impl Default for Waits {
    fn default() -> Waits {
        Waits {
            forward: Duration::from_secs(10),
            idle: Duration::from_secs(5),
            total: Duration::from_secs(15),
        }
    }
}

/// Starts a thread that runs `work`.
type Spawn<'a> = dyn Fn(Box<dyn FnOnce() + Send>) -> io::Result<()> + 'a;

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
    /// at the next round: the port is held, or the thread didn't start. A failure for the same reason as last time adds
    /// no log line.
    pub fn try_start(&mut self, log: &mut dyn Write) -> bool {
        self.start_with(log, &|work| {
            std::thread::Builder::new()
                .name("langfuse-relay".to_owned())
                .spawn(work)
                .map(drop)
        })
    }

    /// `try_start`, with `spawn` starting the relay's thread.
    fn start_with(&mut self, log: &mut dyn Write, spawn: &Spawn<'_>) -> bool {
        let why = match TcpListener::bind(self.address) {
            Ok(listener) => {
                let Some(relay) = self.relay.take() else {
                    return true;
                };
                // The thread takes the relay from here, so one that never started leaves it for the next try.
                let slot = Arc::new(Mutex::new(Some(relay)));
                let theirs = Arc::clone(&slot);
                let started = spawn(Box::new(move || {
                    if let Some(relay) = take(&theirs) {
                        relay.serve(listener);
                    }
                }));
                match started {
                    Ok(()) => {
                        say(log, &format!("relaying traces on {}", self.address));
                        return true;
                    }
                    Err(error) => {
                        self.relay = take(&slot);
                        format!("couldn't start the trace relay, so traces aren't relayed: {error}")
                    }
                }
            }
            Err(error) if error.kind() == ErrorKind::AddrInUse => format!(
                "port {} is already in use by another program, so traces aren't relayed",
                self.address.port()
            ),
            Err(error) => format!(
                "couldn't listen on {}, so traces aren't relayed: {error}",
                self.address
            ),
        };
        if self.last_said.as_deref() != Some(why.as_str()) {
            say(log, &why);
            self.last_said = Some(why);
        }
        false
    }
}

/// What `slot` holds, leaving it empty.
fn take<T>(slot: &Mutex<Option<T>>) -> Option<T> {
    // A panic while it was held can't leave it half-written: it's taken whole.
    lock(slot).take()
}

/// `mutex`, locked. A connection's thread that panicked while holding it left only a whole value: each is set in one
/// step.
fn lock<T: ?Sized>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// What the relay sends with, and where it logs: shared by the threads of the connections it serves at once. None of
/// its locks is held while a connection reads from its caller, writes to it, or forwards to Langfuse.
pub struct Relay {
    held: HeldTarget,
    test_host: Option<String>,
    waits: Waits,
    client: OnceLock<Result<reqwest::blocking::Client, String>>,
    /// Why the last forward failed: logged once until it changes, or a forward succeeds.
    last_failure: Mutex<Option<String>>,
    log: Mutex<Box<dyn Write + Send>>,
    /// Where it hands each SafeAgents check it takes, and the tool spans of each trace batch Langfuse took: the checks
    /// thread. With none, it takes no checks and reads no tool spans.
    checks: Option<Hand>,
    /// Why the last check the checks thread couldn't take was dropped: logged once until it changes.
    last_dropped_check: Mutex<Option<&'static str>>,
    /// Held while a connection parses a trace body, tags it and writes it out again, and for nothing else: a body
    /// parsed into a `serde_json::Value` can take many times its size, so one at a time keeps that to one body's worth
    /// however many connections are served. Never held while reading from a caller, writing to one, or forwarding.
    parsing: Mutex<()>,
}

/// One connection being served: counted in `serving` until it's dropped, when its thread ends (or never started).
struct Serving(Arc<AtomicUsize>);

impl Serving {
    fn start(serving: &Arc<AtomicUsize>) -> Serving {
        serving.fetch_add(1, Ordering::SeqCst);
        Serving(Arc::clone(serving))
    }
}

impl Drop for Serving {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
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
            client: OnceLock::new(),
            last_failure: Mutex::new(None),
            log: Mutex::new(log),
            checks: None,
            last_dropped_check: Mutex::new(None),
            parsing: Mutex::new(()),
        }
    }

    /// The relay, taking SafeAgents checks at `CHECKS_PATH` and handing each to `checks`, with the tool spans of each
    /// trace batch Langfuse took.
    pub fn with_checks(mut self, checks: Hand) -> Relay {
        self.checks = Some(checks);
        self
    }

    /// Answers each connection on `listener` on a thread of its own, up to `MAX_CONNECTIONS` at once, for as long as
    /// the process runs.
    pub fn serve(self, listener: TcpListener) {
        self.serve_with(listener, &|work| {
            std::thread::Builder::new()
                // Linux keeps 15 bytes of a thread's name.
                .name("relay-conn".to_owned())
                .spawn(work)
                .map(drop)
        });
    }

    /// `serve`, with `spawn` starting each connection's thread.
    fn serve_with(self, listener: TcpListener, spawn: &Spawn<'_>) {
        Arc::new(self).serve_shared(listener, spawn);
    }

    /// `serve_with`, for a relay its caller holds too.
    fn serve_shared(self: Arc<Self>, listener: TcpListener, spawn: &Spawn<'_>) {
        let relay = self;
        let serving = Arc::new(AtomicUsize::new(0));
        // Whether the cap, or a thread that wouldn't start, was logged since a connection was last served.
        let mut said_full = false;
        let mut said_no_thread = false;
        loop {
            let stream = match listener.accept() {
                Ok((stream, _)) => stream,
                Err(_) => {
                    // A failed accept (too many open files, say) is tried again shortly, not in a tight loop.
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                }
            };
            // Only this loop adds to `serving`, so it can't pass the cap between this check and the add.
            if serving.load(Ordering::SeqCst) >= MAX_CONNECTIONS {
                drop(stream); // closed unread and unanswered
                if !said_full {
                    relay.say(&format!(
                        "the trace relay is already serving {MAX_CONNECTIONS} connections, so it closed one unanswered"
                    ));
                    said_full = true;
                }
                continue;
            }
            let counted = Serving::start(&serving);
            let theirs = Arc::clone(&relay);
            // A thread that never starts drops `work`, which closes the stream unanswered and uncounts it.
            let started = spawn(Box::new(move || {
                let _counted = counted;
                theirs.handle(stream);
            }));
            match started {
                Ok(()) => {
                    said_full = false;
                    said_no_thread = false;
                }
                Err(error) => {
                    if !said_no_thread {
                        relay.say(&format!(
                            "couldn't start a thread for a trace relay connection: {error}"
                        ));
                        said_no_thread = true;
                    }
                }
            }
        }
    }

    /// Writes `line` to the relay's log.
    fn say(&self, line: &str) {
        say(&mut **lock(&self.log), line);
    }

    /// Reads one request from `stream`, answers it, and closes the connection. Everything read from the caller, the
    /// drain after a refusal included, stops at the connection's deadline, `Waits::total` from now, and each read or
    /// write waits at most `Waits::idle`: limits on this connection alone, as each has a thread of its own.
    fn handle(&self, stream: TcpStream) {
        let deadline = Instant::now() + self.waits.total;
        let port = stream.local_addr().map_or(0, |address| address.port());
        let _ = stream.set_write_timeout(Some(self.waits.idle));
        let mut reader = BufReader::new(Timed {
            stream: &stream,
            idle: self.waits.idle,
            deadline,
        });
        let Some(answer) = self.answer(&mut reader, port) else {
            return; // the caller stopped sending, or closed: no one to answer
        };
        let drain = answer.drain;
        let _ = (&stream).write_all(answer.to_http().as_bytes());
        let _ = stream.shutdown(Shutdown::Write);
        // An unread request body would turn the close into a reset, which can lose the answer just sent.
        let _ = io::copy(&mut reader.take(drain), &mut io::sink());
    }

    /// The answer to the request on `reader`, which arrived on the relay's `port`, or `None` when it closes or stalls
    /// before it's whole.
    fn answer(&self, reader: &mut impl BufRead, port: u16) -> Option<Answer> {
        let head = match read_head(reader) {
            Ok(head) => head,
            Err(HeadError::Closed) => return None,
            Err(HeadError::Bad) => return Some(Answer::refusal(400)),
        };
        if !head.names_the_relay(port) {
            return Some(Answer::refusal(421));
        }
        let check = match head.path() {
            TRACES_PATH => false,
            CHECKS_PATH if self.checks.is_some() => true,
            _ => return Some(Answer::refusal(404)),
        };
        if head.method != "POST" {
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
            return Some(Answer::refusal(413));
        }
        let body = match read_body(reader, framing) {
            Ok(body) => body,
            Err(BodyError::TooLarge) => return Some(Answer::refused_unread(413)),
            Err(BodyError::Bad) => return Some(Answer::refused_unread(400)),
            Err(BodyError::Stopped) => return None,
        };
        if check {
            return Some(self.take_check(&body));
        }
        let (body, tool_spans) = match self.tagged(body) {
            Ok(tagged) => tagged,
            Err(refusal) => return Some(refusal),
        };
        let Some(target) = self.held.get() else {
            return Some(Answer::read(403, NO_TARGET));
        };
        Some(self.forward(&target, body, tool_spans))
    }

    /// The trace batch in `body` with each span's org tag added (`body` itself when none was), and its tool spans when
    /// the relay has a checks thread; or `400 {}` when it isn't JSON in the OTLP shape. Done under `parsing`, after the
    /// whole body is read: one connection at a time, each waiting only on another's parse, never on a caller or
    /// Langfuse.
    fn tagged(&self, body: Vec<u8>) -> Result<(Vec<u8>, Vec<ToolSpan>), Answer> {
        let _parsing = lock(&self.parsing);
        // Declared after the lock, so dropped before it: the parsed form is gone when the next connection parses.
        let Ok(mut traces) = serde_json::from_slice::<Value>(&body) else {
            return Err(Answer::read(400, "{}"));
        };
        let spans = if self.checks.is_some() {
            tool_spans(&traces)
        } else {
            Vec::new()
        };
        let Ok(tagged) = tag_orgs(&mut traces) else {
            return Err(Answer::read(400, "{}"));
        };
        let body = if tagged {
            serde_json::to_vec(&traces).unwrap_or(body)
        } else {
            body
        };
        Ok((body, spans))
    }

    /// Hands the SafeAgents check in `body` to the checks thread, and answers at once: `202 {}`, without waiting for
    /// Langfuse. A body that isn't a `PostedCheck` is `400`; with no target held, `403` and the check is dropped; with
    /// the thread's queue full (or the thread gone), `503 {}` and the check is dropped, with a log line naming which,
    /// once until the cause changes or a check is handed over.
    fn take_check(&self, body: &[u8]) -> Answer {
        let Ok(check) = serde_json::from_slice::<PostedCheck>(body) else {
            return Answer::read(400, "{}");
        };
        if self.held.get().is_none() {
            return Answer::read(403, NO_TARGET);
        }
        let at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let handed = match &self.checks {
            Some(checks) => checks.check(Received {
                check,
                at,
                taken: Instant::now(),
            }),
            // `answer` routes no check here without a checks thread.
            None => return Answer::refusal(404),
        };
        let why = match handed {
            Ok(()) => {
                *lock(&self.last_dropped_check) = None;
                return Answer::read(202, "{}");
            }
            Err(Refused::Full) => "the checks' queue is full",
            Err(Refused::Stopped) => "the checks' thread has stopped",
        };
        // Compared and set under one lock, so two connections dropping for one cause log one line.
        let mut last = lock(&self.last_dropped_check);
        if *last != Some(why) {
            self.say(&format!("dropped a SafeAgents check: {why}"));
            *last = Some(why);
        }
        Answer::read(503, "{}")
    }

    /// Sends `body` to the target's Langfuse, and gives back `200 {}` when it took it, else `502 {}`. Once it took it,
    /// hands `tool_spans` to the checks thread, or drops them when its queue's room for tool spans is full, which is
    /// apart from its checks' room: the relay never waits on it, and tool spans never turn a check away.
    fn forward(&self, target: &LangfuseTarget, body: Vec<u8>, tool_spans: Vec<ToolSpan>) -> Answer {
        let url = format!(
            "{}{OTEL_TRACES_PATH}",
            langfuse_host_from(target.host(), self.test_host.clone())
        );
        let forward = self.waits.forward;
        let client = self.client.get_or_init(|| {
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
        if failure.is_none()
            && !tool_spans.is_empty()
            && let Some(checks) = &self.checks
        {
            // Their checks go on traces of their own when it can't take them now.
            let _ = checks.spans(target.clone(), tool_spans);
        }
        // Compared and set under one lock, taken only once Langfuse has answered or not, so two connections failing for
        // one cause log one line.
        let mut last = lock(&self.last_failure);
        match failure {
            None => {
                *last = None;
                Answer::read(200, "{}")
            }
            Some(why) => {
                if last.as_deref() != Some(why.as_str()) {
                    self.say(&format!("couldn't relay traces to Langfuse: {why}"));
                    *last = Some(why);
                }
                Answer::read(502, "{}")
            }
        }
    }
}

/// The relay's answer when it holds no target.
pub const NO_TARGET: &str = r#"{"error":"no_langfuse_target"}"#;

/// Why a forward got no answer, by kind alone: the error's own text could name more than the kind.
pub(super) fn failure_kind(error: &reqwest::Error, wait: Duration) -> String {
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

/// The most of an unread body the relay reads and throws away after a refusal: more than any body it takes, so a
/// caller that sends a body just over `MAX_BODY` still reads its 413. The connection's deadline bounds it too.
const MAX_DRAIN: u64 = 2 * MAX_BODY as u64;

/// The caller's side of a connection: each read waits at most the idle limit, and none starts after the deadline.
struct Timed<'a> {
    stream: &'a TcpStream,
    idle: Duration,
    deadline: Instant,
}

impl Read for Timed<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let left = self.deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::Error::new(
                ErrorKind::TimedOut,
                "the connection's time is up",
            ));
        }
        self.stream.set_read_timeout(Some(left.min(self.idle)))?;
        let mut stream = self.stream;
        stream.read(buf)
    }
}

/// One answer to the caller: always JSON, always closing the connection.
struct Answer {
    status: u16,
    body: &'static str,
    /// How much of the request's unread body to read and throw away after the answer.
    drain: u64,
}

impl Answer {
    /// Refused from the head, with the body still unread.
    fn refusal(status: u16) -> Answer {
        Answer {
            status,
            body: "{}",
            drain: MAX_DRAIN,
        }
    }

    /// Refused partway through the body, which isn't read any further.
    fn refused_unread(status: u16) -> Answer {
        Answer {
            status,
            body: "{}",
            drain: 0,
        }
    }

    /// Answered after the whole request was read.
    fn read(status: u16, body: &'static str) -> Answer {
        Answer {
            status,
            body,
            drain: 0,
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

    /// One `Host`, of `127.0.0.1:<port>` or `localhost:<port>`: the relay's own address. A web page that reaches the
    /// relay through DNS rebinding sends its own host name, so it's refused (docs/threat-model.md, GL17).
    fn names_the_relay(&self, port: u16) -> bool {
        let mut hosts = self.values("host");
        match (hosts.next(), hosts.next()) {
            (Some(host), None) => ["127.0.0.1", "localhost"]
                .iter()
                .any(|name| host.eq_ignore_ascii_case(&format!("{name}:{port}"))),
            _ => false,
        }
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

/// A chunked body, refused as soon as its chunks pass `limit` bytes together, or its chunk-size lines and trailers
/// pass `MAX_FRAMING` together.
fn read_chunked(reader: &mut impl BufRead, limit: usize) -> Result<Vec<u8>, BodyError> {
    let mut body = Vec::new();
    let mut framing_left = MAX_FRAMING;
    let mut framing_line = |reader: &mut _, line_limit| -> Result<String, BodyError> {
        let line = match read_line(reader, line_limit) {
            Ok(Some(line)) => line,
            Ok(None) => return Err(BodyError::Stopped),
            Err(_) => return Err(BodyError::Bad),
        };
        framing_left = framing_left
            .checked_sub(line.len() + 2)
            .ok_or(BodyError::TooLarge)?;
        Ok(line)
    };
    loop {
        let line = framing_line(reader, 1024)?;
        let size = line.split(';').next().unwrap_or_default().trim();
        let size = usize::from_str_radix(size, 16).map_err(|_| BodyError::Bad)?;
        if size == 0 {
            // Trailers, if any, then the blank line that ends the body.
            loop {
                if framing_line(reader, MAX_HEAD)?.is_empty() {
                    return Ok(body);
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

/// The name Claude Code gives the span of each tool call. Its `claude_code.tool.execution` child carries the same
/// `tool_use_id`, so the name tells them apart.
pub const TOOL_SPAN_NAME: &str = "claude_code.tool";

/// The tool spans in `traces`: each span named `TOOL_SPAN_NAME` with a `tool_use_id` string attribute, a lowercase-hex
/// `traceId` of 32 digits and `spanId` of 16 (Langfuse's ids, so a check under it is under a span Langfuse can find),
/// neither all zeros, and an end time other than 0 (OTLP's invalid ids and unknown time). Any other span is skipped;
/// the shape itself is `tag_orgs`'s to check.
fn tool_spans(traces: &Value) -> Vec<ToolSpan> {
    each(traces, "resourceSpans")
        .flat_map(|resource_span| each(resource_span, "scopeSpans"))
        .flat_map(|scope_span| each(scope_span, "spans"))
        .filter(|span| span.get("name").and_then(Value::as_str) == Some(TOOL_SPAN_NAME))
        .filter_map(|span| {
            let tool_use_id = span
                .get("attributes")
                .and_then(Value::as_array)?
                .iter()
                .find(|attribute| {
                    attribute.get("key").and_then(Value::as_str) == Some("tool_use_id")
                })?
                .pointer("/value/stringValue")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())?;
            let id = |key, length| {
                span.get(key)
                    .and_then(Value::as_str)
                    .filter(|id| id.len() == length && id.bytes().all(is_lower_hex))
                    .filter(|id| id.bytes().any(|digit| digit != b'0'))
            };
            let end = nanos(span.get("endTimeUnixNano")?).filter(|&end| end != 0)?;
            Some(ToolSpan {
                tool_use_id: tool_use_id.to_owned(),
                trace: id("traceId", 32)?.to_owned(),
                span: id("spanId", 16)?.to_owned(),
                end: Duration::from_nanos(end),
            })
        })
        .collect()
}

/// Each value in `value`'s `key` array; none when it has no such array.
fn each<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> + 'a {
    value
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn is_lower_hex(byte: u8) -> bool {
    byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
}

/// An OTLP JSON time in nanoseconds: a string of digits, as OTLP/JSON writes a 64-bit integer, or a number.
fn nanos(time: &Value) -> Option<u64> {
    match time {
        Value::String(digits) if digits.bytes().all(|b| b.is_ascii_digit()) => digits.parse().ok(),
        Value::Number(number) => number.as_u64(),
        _ => None,
    }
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
