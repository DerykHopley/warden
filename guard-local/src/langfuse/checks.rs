//! SafeAgents checks to the company's Langfuse (spec #562, slice 18b-3a): the hook posts each check it takes to the
//! relay (`relay::CHECKS_PATH`), and this thread sends it on, as the root span of a trace of its own, grouped with its
//! Claude Code session by `session.id`, and then as a categorical score on that span.
//!
//! A check Langfuse refuses, or doesn't answer, is dropped: no retry, no queue, as for traces. One log line names the
//! step and the cause, once until it changes; never a key, the body or Langfuse's answer.

use std::io::{self, Write};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::time::Duration;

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

/// The most checks waiting for the thread: past it, the relay turns a check away rather than hold more in memory.
pub const MAX_WAITING: usize = 64;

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

/// A check as the relay took it: the check, and when (time since the Unix epoch).
#[derive(Debug, Clone)]
pub struct Received {
    pub check: PostedCheck,
    pub at: Duration,
}

/// What the checks thread sends with, and where it logs.
pub struct Checks {
    held: HeldTarget,
    test_host: Option<String>,
    wait: Duration,
    client: Option<Result<reqwest::blocking::Client, String>>,
    last_failure: Option<String>,
    log: Box<dyn Write + Send>,
}

impl Checks {
    /// Sends with the target in `held`, to `test_host` instead of the target's host in a debug build when it's set,
    /// waiting at most `wait` for each of Langfuse's answers.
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
            client: None,
            last_failure: None,
            log,
        }
    }

    /// Starts the thread that sends each check the relay hands it, in turn, and gives back what the relay hands them
    /// to.
    pub fn start(self) -> io::Result<SyncSender<Received>> {
        let (hand, checks) = mpsc::sync_channel(MAX_WAITING);
        std::thread::Builder::new()
            .name("safeagents-checks".to_owned())
            .spawn(move || self.run(checks))?;
        Ok(hand)
    }

    fn run(mut self, checks: Receiver<Received>) {
        for received in checks {
            self.send(&received);
        }
    }

    /// Sends `received` as a span, then, once Langfuse took it, as a score; or drops it, with a log line when the
    /// cause is new. With no target held now, sends nothing.
    pub fn send(&mut self, received: &Received) {
        let Some(target) = self.held.get() else {
            return;
        };
        let ids = Ids::of(received);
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

/// The check span's trace id (32 hex digits) and span id (16), from a SHA-256 of the session, the `tool_use_id` and
/// the time the relay took it: the same check sent again has the same ids.
struct Ids {
    trace: String,
    span: String,
}

impl Ids {
    fn of(received: &Received) -> Ids {
        let check = &received.check;
        let mut hasher = Sha256::new();
        hasher.update(check.session_id.as_bytes());
        hasher.update([0]);
        hasher.update(check.tool_use_id.as_deref().unwrap_or_default().as_bytes());
        hasher.update([0]);
        hasher.update(received.at.as_nanos().to_string().as_bytes());
        let hex: String = hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Ids {
            trace: hex[..32].to_owned(),
            span: hex[32..48].to_owned(),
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

/// The check as OTLP/HTTP JSON: one root span, one instant, under a `service.name` of `guard-local`.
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
    let at = received.at.as_nanos().to_string();
    json!({
        "resourceSpans": [{
            "resource": { "attributes": [string_attribute("service.name", "guard-local")] },
            "scopeSpans": [{
                "scope": { "name": "guard-local" },
                "spans": [{
                    "traceId": ids.trace,
                    "spanId": ids.span,
                    "name": CHECK_NAME,
                    "kind": 1,
                    "startTimeUnixNano": at,
                    "endTimeUnixNano": at,
                    "attributes": attributes,
                }],
            }],
        }],
    })
}

/// The check's categorical score on its span, as Langfuse's scores endpoint takes it: a list of one. Its id and
/// timestamp are the same each time the check is sent, which is what Langfuse needs to update it rather than add one.
fn score(received: &Received, ids: &Ids) -> Value {
    json!([{
        "id": ids.score(),
        "traceId": ids.trace,
        "observationId": ids.span,
        "name": CHECK_NAME,
        "value": received.check.safeagents_check.to_string(),
        "dataType": "CATEGORICAL",
        "timestamp": timestamp(received.at),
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
