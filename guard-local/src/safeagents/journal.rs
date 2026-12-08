//! SafeAgents' journal, read by `guard-local hook` (spec #562, slice 16b-1, #1069): the SafeAgents check for the tool
//! call a PostToolUse or PostToolUseFailure event belongs to.
//!
//! SafeAgents at `SAFEAGENTS_PIN` appends one JSON line to `Layout::journal()` for each tool call it doesn't simply
//! pass (`journal.py`, `Guard.allow` in `guard.py`): an `id` (an int, counted on from the file's highest), a `time`
//! (epoch seconds), and `verdict`, `tool`, `arguments` (the call's raw JSON string), `reason`, `signals` (`id`,
//! `severity`, `title`), `judge`, `model` and `task`. Under `--log-only` a call with a reason is `flagged`, and one with
//! only milder signals `suspicious`. A streamed call is held until that line is written, so it's there before Claude
//! Code runs the call (`rewrite.py`).
//!
//! A line carries no session id or `tool_use_id`, so a call is matched by its tool's name and its parsed arguments.
//! Only the verdict, the reason and the signals are read: `arguments` is compared and dropped, and `judge`, `model`
//! and `task` (the user's turns) are never read at all.

use std::collections::BTreeSet;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::Layout;
use crate::device_api::{
    SafeAgentsCheckEvent, SafeAgentsCheckEventHookEventName, SafeAgentsCheckEventSafeagentsCheck,
    SafeAgentsCheckEventSessionId, SafeAgentsSignal,
};

/// How much of the journal's end the hook reads: SafeAgents never prunes it.
pub const JOURNAL_TAIL_BYTES: u64 = 4 * 1024 * 1024;

/// How old an entry may be and still be sent: a tool call's PostToolUse comes long before this.
pub const JOURNAL_MAX_AGE: Duration = Duration::from_secs(60 * 60);

/// The contract's limits (`SAFEAGENTS_CHECK_REASON_MAX`, `SAFEAGENTS_CHECK_SIGNALS_MAX`, and each signal field's).
pub const REASON_MAX_CHARS: usize = 1000;
pub const SIGNALS_MAX: usize = 20;
pub const SIGNAL_FIELD_MAX_CHARS: usize = 256;

/// How long a run waits for another to let go of the sent-checks lock before it gives the check up: well under
/// `HOOK_WAIT`, as the hook takes the check before it sends the event.
pub const LOCK_WAIT: Duration = Duration::from_millis(500);

/// One journal line, as much of it as the hook reads.
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub id: u64,
    /// Epoch seconds, as SafeAgents wrote them.
    pub time: f64,
    pub check: SafeAgentsCheckEventSafeagentsCheck,
    pub tool: String,
    /// `arguments`, parsed.
    pub input: serde_json::Value,
    pub reason: Option<String>,
    pub signals: Vec<Signal>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Signal {
    pub id: String,
    pub severity: String,
    pub title: String,
}

/// A journal line as SafeAgents writes it; fields the hook doesn't read are left out, so they're never kept.
#[derive(Deserialize)]
struct Line {
    id: u64,
    time: f64,
    verdict: String,
    tool: String,
    arguments: String,
    reason: Option<String>,
    #[serde(default)]
    signals: Vec<Signal>,
}

/// The tool call a hook event names.
#[derive(Debug, Clone)]
pub struct ToolCall {
    pub session_id: SafeAgentsCheckEventSessionId,
    pub tool_name: String,
    pub tool_use_id: Option<String>,
    pub tool_input: serde_json::Value,
}

impl ToolCall {
    /// The tool call of a PostToolUse or PostToolUseFailure event, as Claude Code wrote it; `None` for another event,
    /// or one without a session id the contract takes or a tool name.
    pub fn of_event(event: &[u8]) -> Option<ToolCall> {
        #[derive(Deserialize)]
        struct Event {
            hook_event_name: String,
            session_id: String,
            tool_name: String,
            tool_use_id: Option<String>,
            #[serde(default)]
            tool_input: serde_json::Value,
        }
        let event: Event = serde_json::from_slice(event).ok()?;
        if !matches!(
            event.hook_event_name.as_str(),
            "PostToolUse" | "PostToolUseFailure"
        ) {
            return None;
        }
        Some(ToolCall {
            session_id: event.session_id.as_str().try_into().ok()?,
            tool_name: event.tool_name,
            tool_use_id: event.tool_use_id,
            tool_input: event.tool_input,
        })
    }
}

/// The entries in `text` (the journal, or its end) that can be sent at `now`, oldest first: each line that parses,
/// with a `flagged` or `suspicious` verdict, written within `JOURNAL_MAX_AGE` of `now`. Any other line is skipped.
pub fn entries(text: &[u8], now: Duration) -> Vec<Entry> {
    let oldest = now.as_secs_f64() - JOURNAL_MAX_AGE.as_secs_f64();
    text.split(|byte| *byte == b'\n')
        .filter_map(|line| serde_json::from_slice::<Line>(line).ok())
        .filter(|line| line.time.is_finite() && line.time >= oldest)
        .filter_map(|line| {
            let check = match line.verdict.as_str() {
                "flagged" => SafeAgentsCheckEventSafeagentsCheck::Flagged,
                "suspicious" => SafeAgentsCheckEventSafeagentsCheck::Suspicious,
                _ => return None,
            };
            Some(Entry {
                id: line.id,
                time: line.time,
                check,
                tool: line.tool,
                input: parse_arguments(&line.arguments)?,
                reason: line.reason,
                signals: line.signals,
            })
        })
        .collect()
}

/// A call's raw arguments as JSON. SafeAgents records a streamed call with no input as an empty string.
fn parse_arguments(arguments: &str) -> Option<serde_json::Value> {
    if arguments.trim().is_empty() {
        return Some(serde_json::Value::Object(Default::default()));
    }
    serde_json::from_str(arguments).ok()
}

/// The oldest entry not in `sent` whose tool is `call`'s and whose arguments, parsed, equal its input.
pub fn find<'a>(entries: &'a [Entry], call: &ToolCall, sent: &BTreeSet<Sent>) -> Option<&'a Entry> {
    entries.iter().find(|entry| {
        entry.tool == call.tool_name
            && same_json(&entry.input, &call.tool_input)
            && !sent.contains(&Sent::of(entry))
    })
}

/// `a` and `b` are the same JSON, numbers compared by value: SafeAgents keeps the model's raw `5.0` where Claude Code,
/// through JavaScript, writes `5`, and serde_json's own equality tells those apart.
fn same_json(a: &serde_json::Value, b: &serde_json::Value) -> bool {
    use serde_json::Value;
    match (a, b) {
        (Value::Number(a), Value::Number(b)) if a.is_f64() || b.is_f64() => {
            a.as_f64() == b.as_f64()
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_json(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, a)| b.get(key).is_some_and(|b| same_json(a, b)))
        }
        (a, b) => a == b,
    }
}

/// The SafeAgents check `entry` sends for `call`, cut to the contract's limits.
pub fn check_event(entry: &Entry, call: &ToolCall) -> SafeAgentsCheckEvent {
    let cut = |text: &str, max: usize| text.chars().take(max).collect::<String>();
    let signals = entry
        .signals
        .iter()
        .take(SIGNALS_MAX)
        .map(|signal| SafeAgentsSignal {
            id: cut(&signal.id, SIGNAL_FIELD_MAX_CHARS)
                .try_into()
                .expect("cut to the limit"),
            severity: cut(&signal.severity, SIGNAL_FIELD_MAX_CHARS)
                .try_into()
                .expect("cut to the limit"),
            title: cut(&signal.title, SIGNAL_FIELD_MAX_CHARS)
                .try_into()
                .expect("cut to the limit"),
        })
        .collect();
    SafeAgentsCheckEvent {
        hook_event_name: SafeAgentsCheckEventHookEventName::SafeAgentsCheck,
        safeagents_check: entry.check,
        safeagents_reason: entry.reason.as_deref().map(|reason| {
            cut(reason, REASON_MAX_CHARS)
                .try_into()
                .expect("cut to the limit")
        }),
        safeagents_signals: signals,
        session_id: call.session_id.clone(),
        tool_name: call.tool_name.clone(),
        tool_use_id: call.tool_use_id.clone(),
    }
}

/// An entry already sent: its id and time together, as SafeAgents numbers a new journal from 1 again.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Sent {
    pub id: u64,
    pub time: f64,
}

impl Sent {
    fn of(entry: &Entry) -> Sent {
        Sent {
            id: entry.id,
            time: entry.time,
        }
    }
}

// Times are finite (`entries` drops the rest); `total_cmp` makes equality and order total either way.
impl PartialEq for Sent {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}

impl Eq for Sent {}

impl PartialOrd for Sent {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Sent {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.id
            .cmp(&other.id)
            .then(self.time.total_cmp(&other.time))
    }
}

/// The sent-checks file.
#[derive(Debug, Default, Serialize, Deserialize)]
struct SentFile {
    sent: BTreeSet<Sent>,
}

/// The SafeAgents check for `call`, taken from the journal and recorded as sent, so no other run sends it: `None` when
/// there's none to send. The journal and the sent-checks file are read and written under the sent-checks lock, so two
/// runs at once take two entries. Nothing is made when the SafeAgents folder is gone.
pub fn take_check(layout: &Layout, call: &ToolCall, now: Duration) -> Option<SafeAgentsCheckEvent> {
    let _lock = lock(layout).ok()?;
    let text = read_tail(&layout.journal()).ok()?;
    let entries = entries(&text, now);
    let file = layout.sent_checks_file();
    let mut kept: SentFile = std::fs::read(&file)
        .ok()
        .and_then(|text| serde_json::from_slice(&text).ok())
        .unwrap_or_default();
    let entry = find(&entries, call, &kept.sent)?;
    // An entry outside the window is never sent again, so its record can go.
    let oldest = now.as_secs_f64() - JOURNAL_MAX_AGE.as_secs_f64();
    kept.sent.retain(|sent| sent.time >= oldest);
    kept.sent.insert(Sent::of(entry));
    // Unrecorded, it could go twice: it isn't sent.
    crate::hook::save(&file, &kept).ok()?;
    Some(check_event(entry, call))
}

/// The sent-checks lock, held until dropped. Its file is made in the SafeAgents folder, never the folder itself. Held
/// by another run for longer than `LOCK_WAIT` (one stuck on a slow disk), it's given up: the event still goes, and
/// the hook must end within `HOOK_WAIT`.
fn lock(layout: &Layout) -> io::Result<File> {
    use std::fs::TryLockError;
    use std::os::unix::fs::OpenOptionsExt;
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(layout.sent_checks_lock())?;
    let until = std::time::Instant::now() + LOCK_WAIT;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(TryLockError::Error(error)) => return Err(error),
            Err(TryLockError::WouldBlock) if std::time::Instant::now() >= until => {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}

/// The last `JOURNAL_TAIL_BYTES` of `journal`, from the first whole line in them.
fn read_tail(journal: &Path) -> io::Result<Vec<u8>> {
    let mut file = File::open(journal)?;
    let length = file.metadata()?.len();
    let start = length.saturating_sub(JOURNAL_TAIL_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut text = Vec::new();
    file.take(JOURNAL_TAIL_BYTES).read_to_end(&mut text)?;
    if start > 0 {
        // The first line may be cut: it starts after the first newline.
        let cut = text
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(text.len(), |at| at + 1);
        text.drain(..cut);
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The wall clock in the tests, in seconds since the epoch.
    pub const NOW: u64 = 1_800_000_000;

    fn now() -> Duration {
        Duration::from_secs(NOW)
    }

    fn call(tool: &str, input: serde_json::Value) -> ToolCall {
        ToolCall {
            session_id: "s-1".try_into().unwrap(),
            tool_name: tool.to_owned(),
            tool_use_id: Some("toolu_1".to_owned()),
            tool_input: input,
        }
    }

    /// A journal line in the pinned format, written `age` seconds before `NOW`.
    fn line(id: u64, age: u64, verdict: &str, tool: &str, arguments: &str) -> String {
        serde_json::json!({
            "id": id,
            "time": (NOW - age) as f64 + 0.25,
            "verdict": verdict,
            "tool": tool,
            "arguments": arguments,
            "reason": "atif-scan: secret-in-command (high)",
            "signals": [{"id": "secret-in-command", "severity": "high", "title": "A secret in a command"}],
            "judge": null,
            "model": "claude-opus",
            "task": "the user's turns",
        })
        .to_string()
    }

    fn ids(found: Option<&Entry>) -> Option<u64> {
        found.map(|entry| entry.id)
    }

    #[test]
    fn matching_compares_parsed_json_whatever_its_spacing_or_key_order() {
        let text = line(
            1,
            5,
            "flagged",
            "Bash",
            r#"{ "timeout" : 5,"command":"ls -la"}"#,
        );
        let entries = entries(text.as_bytes(), now());
        let input = serde_json::json!({"command": "ls -la", "timeout": 5});
        assert_eq!(
            ids(find(&entries, &call("Bash", input), &BTreeSet::new())),
            Some(1)
        );
    }

    #[test]
    fn numbers_match_by_value_whether_written_5_or_5_0() {
        // SafeAgents keeps the model's raw arguments; Claude Code's tool_input went through JavaScript.
        for (arguments, input) in [
            (
                r#"{"command":"ls","timeout":5.0}"#,
                serde_json::json!({"command": "ls", "timeout": 5}),
            ),
            (
                r#"{"command":"ls","timeout":5}"#,
                serde_json::json!({"command": "ls", "timeout": 5.0}),
            ),
            (
                r#"{"limits":[1, 2.0, {"n": -3.0}]}"#,
                serde_json::json!({"limits": [1.0, 2, {"n": -3}]}),
            ),
        ] {
            let text = line(1, 5, "flagged", "Bash", arguments);
            let entries = entries(text.as_bytes(), now());
            assert_eq!(
                ids(find(&entries, &call("Bash", input), &BTreeSet::new())),
                Some(1),
                "{arguments}"
            );
        }
        // Another value still doesn't match.
        for (arguments, input) in [
            (r#"{"timeout":5.5}"#, serde_json::json!({"timeout": 5})),
            (r#"{"timeout":5}"#, serde_json::json!({"timeout": "5"})),
            (r#"{"timeout":-5}"#, serde_json::json!({"timeout": 5})),
            (
                r#"{"limits":[1, 2]}"#,
                serde_json::json!({"limits": [1, 2, 3]}),
            ),
        ] {
            let text = line(1, 5, "flagged", "Bash", arguments);
            let entries = entries(text.as_bytes(), now());
            assert_eq!(
                ids(find(&entries, &call("Bash", input), &BTreeSet::new())),
                None,
                "{arguments}"
            );
        }
    }

    #[test]
    fn a_lock_held_elsewhere_is_waited_on_briefly_then_the_check_is_given_up() {
        let laptop = crate::test_support::laptop::TempLaptop::new();
        let layout = Layout::new(&laptop.paths);
        std::fs::create_dir_all(layout.journal().parent().unwrap()).unwrap();
        std::fs::write(
            layout.journal(),
            line(1, 5, "flagged", "Bash", r#"{"command":"ls"}"#),
        )
        .unwrap();
        let ls = call("Bash", serde_json::json!({"command": "ls"}));
        // Another run, stuck while holding it.
        let held = File::create(layout.sent_checks_lock()).unwrap();
        held.lock().unwrap();

        let started = std::time::Instant::now();
        assert!(take_check(&layout, &ls, now()).is_none());
        let took = started.elapsed();

        assert!(LOCK_WAIT <= Duration::from_secs(1));
        assert!(took >= LOCK_WAIT, "{took:?}");
        assert!(took < LOCK_WAIT + Duration::from_millis(500), "{took:?}");
        // Once it's let go, the entry is there to take.
        drop(held);
        assert!(take_check(&layout, &ls, now()).is_some());
    }

    #[test]
    fn another_tool_name_or_other_input_does_not_match() {
        let text = line(1, 5, "flagged", "Bash", r#"{"command":"ls -la"}"#);
        let entries = entries(text.as_bytes(), now());
        let none = BTreeSet::new();
        let same_input = serde_json::json!({"command": "ls -la"});
        assert_eq!(ids(find(&entries, &call("Read", same_input), &none)), None);
        let other_input = serde_json::json!({"command": "ls -l"});
        assert_eq!(ids(find(&entries, &call("Bash", other_input), &none)), None);
        let more_input = serde_json::json!({"command": "ls -la", "timeout": 5});
        assert_eq!(ids(find(&entries, &call("Bash", more_input), &none)), None);
    }

    #[test]
    fn of_two_equal_entries_the_oldest_unsent_goes_first() {
        let text = [
            line(1, 9, "flagged", "Bash", r#"{"command":"ls"}"#),
            line(2, 5, "suspicious", "Bash", r#"{"command":"ls"}"#),
        ]
        .join("\n");
        let entries = entries(text.as_bytes(), now());
        let ls = call("Bash", serde_json::json!({"command": "ls"}));
        let mut sent = BTreeSet::new();
        let first = find(&entries, &ls, &sent).unwrap();
        assert_eq!(first.id, 1);
        sent.insert(Sent::of(first));
        assert_eq!(ids(find(&entries, &ls, &sent)), Some(2));
        sent.insert(Sent::of(&entries[1]));
        assert_eq!(ids(find(&entries, &ls, &sent)), None);
    }

    #[test]
    fn an_entry_with_the_id_of_one_sent_but_another_time_is_a_new_one() {
        // SafeAgents numbers a journal made again from 1.
        let text = line(1, 5, "flagged", "Bash", r#"{"command":"ls"}"#);
        let entries = entries(text.as_bytes(), now());
        let sent = BTreeSet::from([Sent {
            id: 1,
            time: (NOW - 50) as f64,
        }]);
        let ls = call("Bash", serde_json::json!({"command": "ls"}));
        assert_eq!(ids(find(&entries, &ls, &sent)), Some(1));
    }

    #[test]
    fn only_flagged_or_suspicious_entries_from_the_last_hour_that_parse_are_read() {
        let hour = JOURNAL_MAX_AGE.as_secs();
        let text = [
            "not json".to_owned(),
            r#"{"id":2,"verdict":"flagged"}"#.to_owned(),
            line(3, 5, "passed", "Bash", "{}"),
            line(4, 5, "blocked", "Bash", "{}"),
            line(5, 5, "allowed", "Bash", "{}"),
            line(6, hour + 1, "flagged", "Bash", "{}"),
            line(7, 5, "flagged", "Bash", "{not json"),
            line(8, 5, "flagged", "Bash", "{}"),
            line(9, 5, "suspicious", "Bash", ""),
        ]
        .join("\n");
        let read: Vec<u64> = entries(text.as_bytes(), now())
            .iter()
            .map(|e| e.id)
            .collect();
        assert_eq!(read, [8, 9]);
    }

    #[test]
    fn a_check_carries_the_calls_ids_and_the_entrys_verdict_reason_and_signals_only() {
        let text = line(1, 5, "suspicious", "Bash", r#"{"command":"ls"}"#);
        let entries = entries(text.as_bytes(), now());
        let check = check_event(
            &entries[0],
            &call("Bash", serde_json::json!({"command": "ls"})),
        );
        assert_eq!(
            serde_json::to_value(&check).unwrap(),
            serde_json::json!({
                "hook_event_name": "SafeAgentsCheck",
                "session_id": "s-1",
                "tool_name": "Bash",
                "tool_use_id": "toolu_1",
                "safeagents_check": "suspicious",
                "safeagents_reason": "atif-scan: secret-in-command (high)",
                "safeagents_signals": [
                    {"id": "secret-in-command", "severity": "high", "title": "A secret in a command"}
                ],
            })
        );
    }

    #[test]
    fn a_long_reason_many_signals_and_long_signal_fields_are_cut_to_the_contracts_limits() {
        // Multi-byte characters, so a cut by bytes would count wrong.
        let long = |n: usize| "é".repeat(n);
        let signal =
            serde_json::json!({"id": long(300), "severity": long(257), "title": long(1000)});
        let text = serde_json::json!({
            "id": 1,
            "time": NOW as f64,
            "verdict": "flagged",
            "tool": "Bash",
            "arguments": "{}",
            "reason": long(1500),
            "signals": vec![signal; 25],
        })
        .to_string();
        let entries = entries(text.as_bytes(), now());
        let check = check_event(&entries[0], &call("Bash", serde_json::json!({})));
        assert_eq!(
            check.safeagents_reason.as_ref().unwrap().chars().count(),
            1000
        );
        assert_eq!(check.safeagents_signals.len(), 20);
        for signal in &check.safeagents_signals {
            assert_eq!(signal.id.chars().count(), 256);
            assert_eq!(signal.severity.chars().count(), 256);
            assert_eq!(signal.title.chars().count(), 256);
        }
        // The generated type takes what was built, read back as Warden reads it.
        let sent = serde_json::to_string(&check).unwrap();
        let read: SafeAgentsCheckEvent = serde_json::from_str(&sent).unwrap();
        assert_eq!(read.safeagents_signals.len(), 20);
        // At the limits exactly, nothing is cut.
        let at = serde_json::json!({
            "id": 1, "time": NOW as f64, "verdict": "flagged", "tool": "Bash", "arguments": "{}",
            "reason": long(1000), "signals": vec![serde_json::json!({"id": long(256), "severity": "high", "title": "t"}); 20],
        })
        .to_string();
        let entries = super::entries(at.as_bytes(), now());
        let check = check_event(&entries[0], &call("Bash", serde_json::json!({})));
        assert_eq!(
            check.safeagents_reason.as_deref().map(String::as_str),
            Some(long(1000).as_str())
        );
        assert_eq!(&*check.safeagents_signals[19].id, &long(256));
    }

    #[test]
    fn a_null_reason_stays_null() {
        let text = r#"{"id":1,"time":1800000000.0,"verdict":"suspicious","tool":"Bash","arguments":"{}","reason":null,"signals":[]}"#;
        let entries = entries(text.as_bytes(), now());
        let check = check_event(&entries[0], &call("Bash", serde_json::json!({})));
        let sent = serde_json::to_value(&check).unwrap();
        assert_eq!(sent["safeagents_reason"], serde_json::Value::Null);
    }

    #[test]
    fn only_the_last_4_mib_of_the_journal_is_read_from_its_first_whole_line() {
        let dir = tempfile::tempdir().unwrap();
        let journal = dir.path().join("journal.jsonl");
        let old = line(1, 5, "flagged", "Bash", r#"{"command":"old"}"#);
        let filler = format!("{}\n", "x".repeat(1023));
        let mut text = format!("{old}\n");
        for _ in 0..(JOURNAL_TAIL_BYTES / 1024) {
            text.push_str(&filler);
        }
        text.push_str(&line(2, 5, "flagged", "Bash", r#"{"command":"new"}"#));
        text.push('\n');
        std::fs::write(&journal, &text).unwrap();
        let tail = read_tail(&journal).unwrap();
        assert!(tail.len() as u64 <= JOURNAL_TAIL_BYTES);
        assert!(tail.starts_with(filler.as_bytes()));
        let read: Vec<u64> = entries(&tail, now()).iter().map(|e| e.id).collect();
        assert_eq!(read, [2]);
    }

    #[test]
    fn only_a_post_tool_use_or_post_tool_use_failure_event_names_a_tool_call() {
        for name in ["PostToolUse", "PostToolUseFailure"] {
            let event = serde_json::json!({
                "session_id": "s-1", "hook_event_name": name, "tool_name": "Bash",
                "tool_input": {"command": "ls"}, "tool_use_id": "toolu_1",
            });
            let call = ToolCall::of_event(event.to_string().as_bytes()).unwrap();
            assert_eq!(call.tool_name, "Bash");
            assert_eq!(call.tool_input, serde_json::json!({"command": "ls"}));
            assert_eq!(call.tool_use_id.as_deref(), Some("toolu_1"));
        }
        for event in [
            serde_json::json!({"session_id": "s-1", "hook_event_name": "PreToolUse", "tool_name": "Bash"}),
            serde_json::json!({"session_id": "s-1", "hook_event_name": "SessionStart"}),
            serde_json::json!({"session_id": "not a session id", "hook_event_name": "PostToolUse", "tool_name": "Bash"}),
        ] {
            assert!(
                ToolCall::of_event(event.to_string().as_bytes()).is_none(),
                "{event}"
            );
        }
        assert!(ToolCall::of_event(b"not json").is_none());
    }
}
