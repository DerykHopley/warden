//! SafeAgents checks to the company's Langfuse (spec #562, slices 18b-3a and 18b-3b): the hook posts each check it
//! takes to the relay (`relay::CHECKS_PATH`), and this thread sends it on as a `safeagents.check` span, then as a
//! categorical score on that span.
//!
//! The relay also hands over the `claude_code.tool` spans of each trace batch Langfuse took (`ToolSpan`), and the
//! thread keeps them in memory, by `tool_use_id` (at most `SEEN_MAX`, none older than an hour). A check whose tool span
//! is kept, or is handed over within `CHECK_WAIT` of the relay taking the check, goes in that span's trace, as its
//! child; any other goes at `CHECK_WAIT` on a trace of its own, grouped with its Claude Code session by `session.id`.
//! A check waiting for its span holds up no other.
//!
//! A check Langfuse refuses, or doesn't answer, is dropped: no retry, no queue, as for traces. One log line names the
//! step and the cause, once until it changes; never a key, the body or Langfuse's answer.

use std::collections::{HashMap, VecDeque};
use std::io::{self, Write};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::relay::{ORG_KEY, failure_kind, tag_orgs};
use super::{HeldTarget, LangfuseTarget, OTEL_TRACES_PATH, langfuse_host_from, say};
use crate::device_api::{
    SafeAgentsCheckEvent, SafeAgentsCheckEventSafeagentsCheck,
    SafeAgentsCheckEventSafeagentsReason, SafeAgentsCheckEventSessionId, SafeAgentsSignal,
};

/// Langfuse's scores endpoint, under the target's host.
pub const SCORES_PATH: &str = "/api/public/scores";

/// The check span's name and the score's.
pub const CHECK_NAME: &str = "safeagents.check";

/// The most checks waiting for their tool spans: one more sends the longest-waiting at once, on its own trace. Also
/// the most the relay's handovers waiting for the thread: past it, the relay turns a check away (and drops tool spans)
/// rather than hold more in memory.
pub const MAX_WAITING: usize = 64;

/// How long a check waits for its tool span to pass the relay: Claude Code's 5 s export interval plus the relay's
/// 10 s forward limit, with room.
pub const CHECK_WAIT: Duration = Duration::from_secs(30);

/// The most tool spans the thread keeps: past it, the oldest goes.
pub const SEEN_MAX: usize = 4096;

/// How long the thread keeps a tool span.
const SEEN_FOR: Duration = Duration::from_secs(60 * 60);

/// A `claude_code.tool` span the relay forwarded and Langfuse took: the call's `tool_use_id`, its trace and span ids
/// (lowercase hex, 32 and 16 digits) and its end time (since the Unix epoch).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolSpan {
    pub tool_use_id: String,
    pub trace: String,
    pub span: String,
    pub end: Duration,
}

/// What the relay hands the checks thread: a check it took, or the tool spans in a trace batch Langfuse took.
#[derive(Debug)]
pub enum Handed {
    Check(Received),
    Spans(Vec<ToolSpan>),
}

/// What the hook posts to the relay for one SafeAgents check: the check's own fields and the login org it read.
/// Never the token, the call's arguments, or any other journal field.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PostedCheck {
    pub session_id: SafeAgentsCheckEventSessionId,
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
    pub safeagents_check: SafeAgentsCheckEventSafeagentsCheck,
    #[serde(default)]
    pub safeagents_reason: Option<SafeAgentsCheckEventSafeagentsReason>,
    pub safeagents_signals: Vec<SafeAgentsSignal>,
    /// The Claude Code login org the hook read, when it read one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub organization_id: Option<String>,
}

impl PostedCheck {
    /// `check`, as the hook posts it, with the login org it read.
    pub fn of(check: &SafeAgentsCheckEvent, organization_id: Option<String>) -> PostedCheck {
        PostedCheck {
            session_id: check.session_id.clone(),
            tool_name: check.tool_name.clone(),
            tool_use_id: check.tool_use_id.clone(),
            safeagents_check: check.safeagents_check,
            safeagents_reason: check.safeagents_reason.clone(),
            safeagents_signals: check.safeagents_signals.clone(),
            organization_id,
        }
    }
}

/// A check as the relay took it: the check, and when (time since the Unix epoch, and on the monotonic clock its wait
/// for its tool span counts from).
#[derive(Debug, Clone)]
pub struct Received {
    pub check: PostedCheck,
    pub at: Duration,
    pub taken: Instant,
}

/// What the checks thread sends with, and where it logs.
pub struct Checks {
    held: HeldTarget,
    test_host: Option<String>,
    wait: Duration,
    check_wait: Duration,
    client: Option<Result<reqwest::blocking::Client, String>>,
    last_failure: Option<String>,
    log: Box<dyn Write + Send>,
}

impl Checks {
    /// Sends with the target in `held`, to `test_host` instead of the target's host in a debug build when it's set,
    /// waiting at most `wait` for each of Langfuse's answers, and `CHECK_WAIT` for each check's tool span.
    pub fn new(
        held: HeldTarget,
        test_host: Option<String>,
        wait: Duration,
        log: Box<dyn Write + Send>,
    ) -> Checks {
        Checks {
            held,
            test_host,
            wait,
            check_wait: CHECK_WAIT,
            client: None,
            last_failure: None,
            log,
        }
    }

    /// The same, with each check waiting `check_wait` for its tool span instead.
    pub fn with_check_wait(mut self, check_wait: Duration) -> Checks {
        self.check_wait = check_wait;
        self
    }

    /// Starts the thread that sends each check the relay hands it, and gives back what the relay hands checks and
    /// tool spans to.
    pub fn start(self) -> io::Result<SyncSender<Handed>> {
        let (hand, handed) = mpsc::sync_channel(MAX_WAITING);
        std::thread::Builder::new()
            .name("safeagents-checks".to_owned())
            .spawn(move || self.run(handed))?;
        Ok(hand)
    }

    /// Takes what the relay hands over, and sends each check when its tool span comes or its wait runs out, until the
    /// relay is gone and no check waits.
    fn run(mut self, handed: Receiver<Handed>) {
        let mut seen = Seen::default();
        let mut waiting: VecDeque<Waiting> = VecDeque::new();
        let mut open = true;
        loop {
            // Each check whose wait ran out goes on its own trace, in the order they came.
            while let Some(due) = waiting
                .iter()
                .position(|check| check.until <= Instant::now())
            {
                if let Some(check) = waiting.remove(due) {
                    self.send(&check.received);
                }
            }
            let next = waiting.iter().map(|check| check.until).min();
            let message = match (open, next) {
                (true, None) => handed.recv().map_err(|_| RecvTimeoutError::Disconnected),
                (true, Some(until)) => {
                    handed.recv_timeout(until.saturating_duration_since(Instant::now()))
                }
                (false, None) => return,
                (false, Some(until)) => {
                    std::thread::sleep(until.saturating_duration_since(Instant::now()));
                    continue;
                }
            };
            match message {
                Ok(Handed::Check(received)) => self.take(received, &mut seen, &mut waiting),
                Ok(Handed::Spans(spans)) => self.keep(spans, &mut seen, &mut waiting),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => open = false,
            }
        }
    }

    /// Sends `received` under its tool span when it's kept; else leaves it waiting for it, sending the longest-waiting
    /// check on its own trace first when `MAX_WAITING` already wait.
    fn take(&mut self, received: Received, seen: &mut Seen, waiting: &mut VecDeque<Waiting>) {
        if let Some(tool) = seen.span_for(&received.check, Instant::now()) {
            self.send_under(&received, Some(&tool));
            return;
        }
        if waiting.len() >= MAX_WAITING
            && let Some(longest) = waiting.pop_front()
        {
            self.send(&longest.received);
        }
        let until = received.taken + self.check_wait;
        waiting.push_back(Waiting { received, until });
    }

    /// Keeps `spans`, then sends each waiting check whose tool span is among them under it, in the order they came.
    fn keep(&mut self, spans: Vec<ToolSpan>, seen: &mut Seen, waiting: &mut VecDeque<Waiting>) {
        let now = Instant::now();
        for span in spans {
            seen.keep(span, now);
        }
        let mut next = 0;
        while next < waiting.len() {
            match seen.span_for(&waiting[next].received.check, now) {
                Some(tool) => {
                    if let Some(check) = waiting.remove(next) {
                        self.send_under(&check.received, Some(&tool));
                    }
                }
                None => next += 1,
            }
        }
    }

    /// Sends `received` on a trace of its own: as a span, then, once Langfuse took it, as a score; or drops it, with a
    /// log line when the cause is new. With no target held now, sends nothing.
    pub fn send(&mut self, received: &Received) {
        self.send_under(received, None);
    }

    /// `send`, as a child of `tool`'s span in its trace, at its end, when it's given.
    fn send_under(&mut self, received: &Received, tool: Option<&ToolSpan>) {
        let Some(target) = self.held.get() else {
            return;
        };
        let ids = Ids::of(received, tool);
        let mut span = span(received, &ids);
        // The span is built here, so its shape is OTLP's: it only fails to tag on a body it didn't build.
        let _ = tag_orgs(&mut span);
        let sent = self
            .post(&target, OTEL_TRACES_PATH, &span, true)
            .map_err(|why| format!("couldn't send a SafeAgents check's span to Langfuse: {why}"))
            .and_then(|()| {
                self.post(&target, SCORES_PATH, &score(received, &ids), false)
                    .map_err(|why| {
                        format!("couldn't send a SafeAgents check's score to Langfuse: {why}")
                    })
            });
        match sent {
            Ok(()) => self.last_failure = None,
            Err(line) => {
                if self.last_failure.as_deref() != Some(line.as_str()) {
                    say(&mut self.log, &line);
                    self.last_failure = Some(line);
                }
            }
        }
    }

    /// POSTs `body` to `path` under the target's host, with the key; `Err` says why Langfuse didn't take it, by its
    /// status or the failure's kind alone. The span is taken on any 2xx, as the relay's forward takes traces; for the
    /// score, a 207 is a refusal: it didn't go in whole.
    fn post(
        &mut self,
        target: &LangfuseTarget,
        path: &str,
        body: &Value,
        traces: bool,
    ) -> Result<(), String> {
        let url = format!(
            "{}{path}",
            langfuse_host_from(target.host(), self.test_host.clone())
        );
        let wait = self.wait;
        let client = self.client.get_or_insert_with(|| {
            reqwest::blocking::Client::builder()
                .timeout(wait)
                // The key goes to the target's host alone.
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|_| "Guard Local couldn't make an HTTP client".to_owned())
        });
        let client = client.as_ref().map_err(Clone::clone)?;
        let mut request = client
            .post(url)
            .basic_auth(&target.public_key, Some(&target.secret_key))
            .header("content-type", "application/json");
        if traces {
            request = request.header("x-langfuse-ingestion-version", "4");
        }
        let answer = request
            .body(body.to_string())
            .send()
            .map_err(|error| failure_kind(&error, wait))?;
        let status = answer.status();
        if status.is_success() && (traces || status != reqwest::StatusCode::MULTI_STATUS) {
            Ok(())
        } else {
            Err(format!("it answered {status}"))
        }
    }
}

/// A check waiting for its tool span, until `until`.
struct Waiting {
    received: Received,
    until: Instant,
}

/// The tool spans the thread keeps, by `tool_use_id`, each with when it was kept: at most `SEEN_MAX`, none kept longer
/// than `SEEN_FOR`.
#[derive(Default)]
struct Seen {
    /// Their `tool_use_id`s, oldest first.
    order: VecDeque<String>,
    spans: HashMap<String, (ToolSpan, Instant)>,
}

impl Seen {
    /// Keeps `span`, from `now`, putting the oldest out past `SEEN_MAX`. A span for a `tool_use_id` already kept takes
    /// its place, keeping its age.
    fn keep(&mut self, span: ToolSpan, now: Instant) {
        self.forget_old(now);
        if let Some(kept) = self.spans.get_mut(&span.tool_use_id) {
            kept.0 = span;
            return;
        }
        self.order.push_back(span.tool_use_id.clone());
        self.spans.insert(span.tool_use_id.clone(), (span, now));
        if self.order.len() > SEEN_MAX
            && let Some(oldest) = self.order.pop_front()
        {
            self.spans.remove(&oldest);
        }
    }

    /// The kept tool span of `check`'s call, if it has a `tool_use_id` and the span is kept.
    fn span_for(&mut self, check: &PostedCheck, now: Instant) -> Option<ToolSpan> {
        self.forget_old(now);
        let tool_use_id = check.tool_use_id.as_deref()?;
        self.spans.get(tool_use_id).map(|(span, _)| span.clone())
    }

    /// Puts out each span kept `SEEN_FOR` or longer.
    fn forget_old(&mut self, now: Instant) {
        while let Some(oldest) = self.order.front() {
            let kept = self.spans.get(oldest).map(|(_, kept)| *kept);
            if kept.is_some_and(|kept| now.duration_since(kept) < SEEN_FOR) {
                return;
            }
            if let Some(oldest) = self.order.pop_front() {
                self.spans.remove(&oldest);
            }
        }
    }
}

/// Where and when the check's span goes: its trace id (32 hex digits), its own span id (16), its parent span's id,
/// and its time (since the Unix epoch).
///
/// Its span id, and its own trace's id, come from a SHA-256 of the session and the `tool_use_id` alone, so the same
/// check sent again, however much later, has the same ids. A check with no `tool_use_id` has nothing else of its own
/// to tell it from another check in its session, so the time the relay took it goes in too. Joined, the check is in
/// its tool span's trace, under that span, at that span's end; else on its own trace, at the time the relay took it.
struct Ids {
    trace: String,
    span: String,
    parent: Option<String>,
    at: Duration,
}

impl Ids {
    fn of(received: &Received, tool: Option<&ToolSpan>) -> Ids {
        let check = &received.check;
        let mut hasher = Sha256::new();
        hasher.update(check.session_id.as_bytes());
        hasher.update([0]);
        match &check.tool_use_id {
            Some(tool_use_id) => hasher.update(tool_use_id.as_bytes()),
            None => {
                hasher.update([0]);
                hasher.update(received.at.as_nanos().to_string().as_bytes());
            }
        }
        let hex: String = hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let span = hex[32..48].to_owned();
        match tool {
            Some(tool) => Ids {
                trace: tool.trace.clone(),
                span,
                parent: Some(tool.span.clone()),
                at: tool.end,
            },
            None => Ids {
                trace: hex[..32].to_owned(),
                span,
                parent: None,
                at: received.at,
            },
        }
    }

    /// The score's id: from the span's, so a resend updates the score rather than adds one.
    fn score(&self) -> String {
        format!("{CHECK_NAME}-{}", self.span)
    }
}

fn string_attribute(key: &str, value: &str) -> Value {
    json!({ "key": key, "value": { "stringValue": value } })
}

/// The check as OTLP/HTTP JSON: one span, one instant, under a `service.name` of `guard-local`: a root, or its tool
/// span's child.
fn span(received: &Received, ids: &Ids) -> Value {
    let check = &received.check;
    let mut attributes = vec![string_attribute("session.id", &check.session_id)];
    if let Some(tool_use_id) = &check.tool_use_id {
        attributes.push(string_attribute("tool_use_id", tool_use_id));
    }
    attributes.push(string_attribute("tool_name", &check.tool_name));
    attributes.push(string_attribute(
        CHECK_NAME,
        &check.safeagents_check.to_string(),
    ));
    if let Some(reason) = &check.safeagents_reason {
        attributes.push(string_attribute("safeagents.reason", reason));
    }
    let signals = serde_json::to_string(&check.safeagents_signals).unwrap_or_default();
    attributes.push(string_attribute("safeagents.signals", &signals));
    if let Some(org) = &check.organization_id {
        attributes.push(string_attribute(ORG_KEY, org));
    }
    let at = ids.at.as_nanos().to_string();
    let mut span = json!({
        "traceId": ids.trace,
        "spanId": ids.span,
        "name": CHECK_NAME,
        "kind": 1,
        "startTimeUnixNano": at,
        "endTimeUnixNano": at,
        "attributes": attributes,
    });
    if let Some(parent) = &ids.parent {
        span["parentSpanId"] = json!(parent);
    }
    json!({
        "resourceSpans": [{
            "resource": { "attributes": [string_attribute("service.name", "guard-local")] },
            "scopeSpans": [{
                "scope": { "name": "guard-local" },
                "spans": [span],
            }],
        }],
    })
}

/// The check's categorical score on its span, as Langfuse's scores endpoint takes it: a list of one. Langfuse updates
/// a score, rather than adds one, when its id, name and date (`toDate(timestamp)`) match: the id is the same each time
/// the check is sent, and so is the timestamp of a joined check, its tool span's end.
fn score(received: &Received, ids: &Ids) -> Value {
    json!([{
        "id": ids.score(),
        "traceId": ids.trace,
        "observationId": ids.span,
        "name": CHECK_NAME,
        "value": received.check.safeagents_check.to_string(),
        "dataType": "CATEGORICAL",
        "timestamp": timestamp(ids.at),
    }])
}

/// `at` (time since the Unix epoch) as an ISO 8601 UTC time to the millisecond: `2027-01-15T08:00:00.000Z`.
fn timestamp(at: Duration) -> String {
    let seconds = at.as_secs();
    let (year, month, day) = civil_date(i64::try_from(seconds / 86_400).unwrap_or_default());
    let of_day = seconds % 86_400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        of_day / 3600,
        of_day % 3600 / 60,
        of_day % 60,
        at.subsec_millis()
    )
}

/// The proleptic Gregorian date `days` after 1970-01-01 (Howard Hinnant's `civil_from_days`).
fn civil_date(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month as u32, day as u32)
}

#[cfg(test)]
mod tests;
