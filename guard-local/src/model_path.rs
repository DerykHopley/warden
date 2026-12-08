//! Whether Claude Code's model calls go through SafeAgents (spec #562, slice 15b): one decision, from whether the
//! laptop is linked, what SafeAgents' supervisor last said, the `ANTHROPIC_BASE_URL` the shell had at login, and the
//! one in Claude Code's user settings. `apply` makes the settings file match it, `status` shows it, and the supervisor
//! applies it each time SafeAgents' health changes, and again while it runs.

use std::ffi::{OsStr, OsString};
use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::claude_settings;
use crate::device_api::DeviceKind;
use crate::device_file::LinkedDevice;
use crate::langfuse::{TraceWiring, Wiring};
use crate::lock::{InstallLock, LockError};
use crate::paths::{ClaudeFolder, Paths};
use crate::safeagents::{self, Health};

/// What a base URL that isn't a URL is kept as, in place of the value, which may hold a credential.
pub const NOT_A_URL: &str = "set (not a URL)";

/// A kept origin as a line that already says the base URL "is set" shows it in brackets: `NOT_A_URL` as `not a URL`,
/// so it doesn't read `(set (not a URL))` (#950); any other origin as it is.
fn shown_origin(origin: &str) -> &str {
    if origin == NOT_A_URL {
        "not a URL"
    } else {
        origin
    }
}

/// Whether Claude Code's model calls go through SafeAgents.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Guard Local's `ANTHROPIC_BASE_URL` belongs in user settings.
    Through,
    /// It doesn't, and why.
    NotThrough(Reason),
}

/// Why Claude Code's model calls don't go through SafeAgents.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reason {
    NotLinked,
    NotRunning,
    /// The shell `login` ran in set a base URL: its origin.
    InShell {
        origin: String,
    },
    /// User settings hold another base URL: the file, and that URL's origin.
    InSettings {
        file: PathBuf,
        origin: String,
    },
    /// The settings file can't be changed: the file, and why.
    CantChange {
        file: PathBuf,
        why: String,
    },
    /// `device.json` can't be read, and why: which settings folder login routed isn't known, so no file is changed
    /// (#930 review), rather than maybe the wrong one.
    DeviceUnreadable {
        why: String,
    },
}

impl fmt::Display for Decision {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Decision::Through => write!(f, "through SafeAgents ({})", safeagents::base_url()),
            Decision::NotThrough(reason) => write!(f, "not through SafeAgents: {reason}"),
        }
    }
}

impl fmt::Display for Reason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Reason::NotLinked => f.write_str("this laptop isn't linked: run guard-local login"),
            Reason::NotRunning => f.write_str("SafeAgents isn't running"),
            Reason::InShell { .. } | Reason::InSettings { .. } => write!(
                f,
                "{}, so Guard Local stays out of the way",
                self.base_url_set().unwrap_or_default()
            ),
            Reason::CantChange { file, why } => {
                write!(f, "{} can't be changed: {why}", file.display())
            }
            Reason::DeviceUnreadable { why } => write!(f, "{NO_FOLDER} ({why})"),
        }
    }
}

impl Reason {
    /// Where a base URL of the developer's own is set, with its origin, for `InShell` and `InSettings`:
    /// `ANTHROPIC_BASE_URL is set in your shell (<origin>)`. `status` and `login` both say it.
    pub fn base_url_set(&self) -> Option<String> {
        match self {
            Reason::InShell { origin } => Some(format!(
                "ANTHROPIC_BASE_URL is set in your shell ({})",
                shown_origin(origin)
            )),
            Reason::InSettings { file, origin } => Some(format!(
                "ANTHROPIC_BASE_URL is set in {} ({})",
                file.display(),
                shown_origin(origin)
            )),
            _ => None,
        }
    }
}

/// The decision, from its four inputs: whether the laptop is linked; the supervisor's `health`; the shell's base URL
/// as `login` kept it (an origin, or `NOT_A_URL`); and the base URL in user settings (`settings_file`), or why that
/// file can't be read. Through SafeAgents only when linked, running, with no shell base URL, and user settings with
/// none (an empty value counts as none, as in the shell) or Guard Local's own; otherwise the first reason that holds,
/// in `Reason`'s order.
pub fn decide(
    linked: bool,
    health: &Health,
    shell_base_url: Option<&str>,
    settings_file: &Path,
    settings_base_url: Result<Option<&str>, &str>,
) -> Decision {
    let reason = if !linked {
        Reason::NotLinked
    } else if *health != Health::Running {
        Reason::NotRunning
    } else if let Some(origin) = shell_base_url {
        Reason::InShell {
            origin: origin.to_owned(),
        }
    } else {
        match settings_base_url {
            Ok(None) => return Decision::Through,
            Ok(Some(url)) if url.is_empty() || safeagents::is_base_url(url) => {
                return Decision::Through;
            }
            Ok(Some(url)) => Reason::InSettings {
                file: settings_file.to_path_buf(),
                origin: origin(url),
            },
            Err(why) => Reason::CantChange {
                file: settings_file.to_path_buf(),
                why: why.to_owned(),
            },
        }
    };
    Decision::NotThrough(reason)
}

/// What's said, before why, when `device.json` can't be read: which settings folder login routed isn't known.
const NO_FOLDER: &str =
    "Guard Local can't tell which Claude Code settings folder login routed, so it changes none";

/// The decision for this laptop now, with SafeAgents' `health`: reads `device.json` and the routed folder's user
/// settings. A `device.json` that can't be read is `DeviceUnreadable`: no folder is known to read.
pub fn decide_now(paths: &Paths, health: &Health) -> Decision {
    match Laptop::now(paths) {
        Ok(laptop) => laptop.decide(health, &claude_settings::base_url(&laptop.folder)),
        Err(reason) => Decision::NotThrough(reason),
    }
}

/// What `device.json` says now: the linked Device, and the Claude Code settings folder its login routed
/// (`device_file::routed_claude_folder`). Read each time, so a login from another folder takes effect in the running
/// service.
struct Laptop {
    device: Option<LinkedDevice>,
    folder: ClaudeFolder,
}

impl Laptop {
    /// `Err` (`DeviceUnreadable`) when `device.json` can't be read.
    fn now(paths: &Paths) -> Result<Laptop, Reason> {
        let device = LinkedDevice::load(paths).map_err(|why| Reason::DeviceUnreadable { why })?;
        let folder = match &device {
            Some(device) => device.claude_folder(paths),
            None => paths.default_claude_folder(),
        };
        Ok(Laptop { device, folder })
    }

    /// The decision, with the routed folder's base URL already read.
    fn decide(&self, health: &Health, settings: &Result<Option<String>, String>) -> Decision {
        decide(
            self.device.is_some(),
            health,
            self.device
                .as_ref()
                .and_then(|device| device.shell_base_url.as_deref()),
            &self.folder.settings(),
            settings
                .as_ref()
                .map(Option::as_deref)
                .map_err(String::as_str),
        )
    }
}

/// What `status` adds when SafeAgents isn't running: a value put in reaches an open session from its next turn, but
/// taking it out doesn't unset it in a session already running (docs/research/guard-local.md §3).
pub const OPEN_SESSIONS: &str =
    "Claude Code sessions started while it was in the path keep calling it until they're restarted";

/// `status`'s `model calls:` line: the decision the supervisor applies, from the health it last wrote while the
/// service runs (none yet is `Starting`; a service that isn't running has no SafeAgents), told from what user settings
/// hold now, which is what a new Claude Code session reads (`status_said`).
pub fn status_line(paths: &Paths, service_running: bool) -> String {
    let health = if service_running {
        safeagents::read_health(&safeagents::Layout::new(paths)).unwrap_or(Health::Starting)
    } else {
        Health::NotRunning {
            reason: "the service isn't running".to_owned(),
        }
    };
    // As `status`'s `claude settings:` and `linked:` lines say it: unknown, and why.
    let laptop = match Laptop::now(paths) {
        Ok(laptop) => laptop,
        Err(reason) => return format!("unknown: {reason}"),
    };
    let settings = claude_settings::base_url(&laptop.folder);
    let decision = laptop.decide(&health, &settings);
    let holds_ours = holds_ours(&settings);
    let cant_write = match (&decision, holds_ours) {
        (Decision::Through, false) => claude_settings::cant_write(&laptop.folder),
        _ => None,
    };
    status_said(decision, holds_ours, cant_write, &laptop.folder.settings())
}

/// The `model calls:` line for `decision`, when user settings (`file`) hold Guard Local's base URL (`holds_ours`) or
/// not, and why the file can't be written, if it can't (`cant_write`). Through SafeAgents only once the file holds it:
/// until then a file that can't be written says why, and one that can says it isn't there yet (another run holds the
/// lock, say). A value of Guard Local's still there when it shouldn't be is said as it is: new sessions call SafeAgents.
fn status_said(
    decision: Decision,
    holds_ours: bool,
    cant_write: Option<String>,
    file: &Path,
) -> String {
    match decision {
        Decision::Through if holds_ours => decision.to_string(),
        Decision::Through => match cant_write {
            Some(why) => Decision::NotThrough(Reason::CantChange {
                file: file.to_path_buf(),
                why,
            })
            .to_string(),
            None => format!(
                "not through SafeAgents yet: Guard Local hasn't written its ANTHROPIC_BASE_URL into {}",
                file.display()
            ),
        },
        Decision::NotThrough(reason) if holds_ours => {
            let leftover = format!(
                "sent to SafeAgents ({}) by Guard Local's ANTHROPIC_BASE_URL, still in {}, though {reason}",
                safeagents::base_url(),
                file.display()
            );
            match reason {
                Reason::NotRunning => format!(
                    "{leftover}: new Claude Code sessions' model calls fail until it answers again or Guard Local \
                     takes it out"
                ),
                _ => leftover,
            }
        }
        decision @ Decision::NotThrough(Reason::NotRunning) => {
            format!("{decision}; {OPEN_SESSIONS}")
        }
        decision => decision.to_string(),
    }
}

/// `status`'s `traces:` line: told from what user settings hold now, which is what a new Claude Code session reads,
/// and whether the service runs; or why they aren't sent, the first `TraceReason` that holds, `kind` being the one
/// Warden holds when `status` could ask it. The service's Langfuse target and relay can't be seen from here, so when
/// everything else holds it says either may be why. Never a value, a key or the Langfuse host.
pub fn traces_line(paths: &Paths, service_running: bool, kind: Option<DeviceKind>) -> String {
    let health = if service_running {
        safeagents::read_health(&safeagents::Layout::new(paths)).unwrap_or(Health::Starting)
    } else {
        Health::NotRunning {
            reason: "the service isn't running".to_owned(),
        }
    };
    let mut laptop = match Laptop::now(paths) {
        Ok(laptop) => laptop,
        Err(reason) => return format!("unknown: {reason}"),
    };
    let file = laptop.folder.settings();
    let telemetry = match claude_settings::telemetry(&laptop.folder) {
        Ok(telemetry) => telemetry,
        Err(why) => return format!("unknown: {why}"),
    };
    if telemetry.ours_to_take && !service_running {
        return format!(
            "Guard Local's trace variables are still in {}, though the service isn't running: new Claude Code \
             sessions' traces go nowhere",
            file.display()
        );
    }
    if let (Some(device), Some(kind)) = (laptop.device.as_mut(), kind) {
        device.kind = kind;
    }
    let decision = laptop.decide(&health, &claude_settings::base_url(&laptop.folder));
    // Read as the service's next re-check reads it (`Plan::now`): Guard Local's variables in the file while a reason
    // holds are about to come out, so they're "not sent" already. Only the service's wiring, unseen here, is assumed.
    match trace_reason(&laptop, &decision, &telemetry, None) {
        None | Some(TraceReason::ServiceUnknown) if telemetry.ours_to_take => traces_sent(),
        why => format!("not sent: {}", why.unwrap_or(TraceReason::ServiceUnknown)),
    }
}

/// The names of the developer's own telemetry variables in the shell `login` runs in (`claude_settings::theirs`),
/// sorted, never their values. Guard Local's own values beside its own endpoint aren't theirs: a login run inside a
/// Claude Code session inherits settings' `env`. A value that isn't valid UTF-8 is set, so it counts; a name that isn't
/// is no name Claude Code reads.
pub fn shell_telemetry(vars: impl IntoIterator<Item = (OsString, OsString)>) -> Vec<String> {
    let mut set = Vec::new();
    let mut not_utf8 = Vec::new();
    for (name, value) in vars {
        let Ok(name) = name.into_string() else {
            continue;
        };
        match value.into_string() {
            Ok(value) => set.push((name, value)),
            Err(_) if claude_settings::is_telemetry_name(&name) => not_utf8.push(name),
            Err(_) => {}
        }
    }
    let vars: Vec<(&str, &str)> = set
        .iter()
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .collect();
    let mut names = claude_settings::theirs(&vars);
    names.extend(not_utf8);
    names.sort();
    names.dedup();
    names
}

/// Whether user settings, as read, hold Guard Local's own base URL (`safeagents::is_base_url`).
fn holds_ours(settings: &Result<Option<String>, String>) -> bool {
    matches!(settings, Ok(Some(url)) if safeagents::is_base_url(url))
}

/// How long `apply` waits for the install lock (`InstallLock`) before it leaves the file for this round: a login holds
/// it for a moment while it writes its hook; an install or uninstall holds it for its whole run, and an uninstall takes
/// the base URL out itself.
pub const LOCK_WAIT: Duration = Duration::from_millis(500);

/// What `apply` did to the settings file: to Guard Local's base URL, or to its trace variables.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Change {
    /// Nothing: the file already matched the decision, or can't be read (the decision says why).
    None,
    /// It added Guard Local's entries.
    Added,
    /// It took Guard Local's entries out.
    Removed,
    /// Guard Local's trace variables belong in the file, but couldn't be added: why, naming the file. (A base URL
    /// that can't be added makes the decision `CantChange` instead.)
    NotAdded(String),
    /// Guard Local's entries are there and should go, but couldn't be taken out: why, naming the file.
    NotRemoved(String),
    /// Another install, uninstall or login held the lock past `LOCK_WAIT`: the file is left for this round.
    Busy,
}

/// What `apply` decided, and what it did to the settings file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Applied {
    pub decision: Decision,
    pub change: Change,
    /// What it did to Guard Local's trace variables (`claude_settings::trace_variables`).
    pub traces: Change,
    /// Why Claude Code's traces aren't sent, as it planned them; `None` while they are.
    pub not_sent: Option<TraceReason>,
    /// The settings file it read and changed: the routed folder's, as `device.json` named it then; `None` when
    /// `device.json` can't be read, and no file was read or changed.
    pub file: Option<PathBuf>,
}

/// Why Claude Code's traces don't go to the company's Langfuse, the first that holds, in this order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TraceReason {
    NotLinked,
    /// Claude Code's model calls don't go through SafeAgents.
    NotThrough,
    /// The shell `login` ran in set telemetry of the developer's own: its names.
    InShell(Vec<String>),
    /// User settings hold telemetry of the developer's own: the file, and its names.
    InSettings {
        file: PathBuf,
        names: Vec<String>,
    },
    /// `device.json` is from before login checked the shell for telemetry.
    NoShellCheck,
    Personal,
    /// Warden gave the service no Langfuse target for this laptop.
    NoTarget,
    /// The service's relay isn't listening.
    NoRelay,
    /// `status` can't see the service's Langfuse target or relay: one of the last two.
    ServiceUnknown,
}

impl fmt::Display for TraceReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let relay = crate::langfuse::relay_address();
        match self {
            TraceReason::NotLinked => f.write_str("this laptop isn't linked"),
            TraceReason::NotThrough => f.write_str(
                "Claude Code's model calls don't go through SafeAgents (the `model calls:` line says why)",
            ),
            TraceReason::InShell(names) => write!(
                f,
                "{} set in your shell at login, so Guard Local stays out of the way",
                names.join(", ")
            ),
            TraceReason::InSettings { file, names } => write!(
                f,
                "{} set in {}, so Guard Local stays out of the way",
                names.join(", "),
                file.display()
            ),
            TraceReason::NoShellCheck => f.write_str(
                "log in again so Guard Local can check your shell for telemetry of your own",
            ),
            TraceReason::Personal => f.write_str("a Personal device sends no traces"),
            TraceReason::NoTarget => f.write_str("Warden gave no Langfuse target for this laptop"),
            TraceReason::NoRelay => write!(f, "Guard Local's relay can't listen on {relay}"),
            TraceReason::ServiceUnknown => write!(
                f,
                "the service holds no Langfuse target from Warden, or its relay can't listen on {relay}: its log \
                 says which"
            ),
        }
    }
}

/// Where Claude Code's traces go while Guard Local's trace variables are in user settings.
fn traces_sent() -> String {
    format!(
        "to your company's Langfuse, through Guard Local's relay (http://{})",
        crate::langfuse::relay_address()
    )
}

/// Why Claude Code's traces aren't sent, the first `TraceReason` that holds; `None` when they belong in user settings.
/// `wiring` is the service's (`None` where it can't be seen, as in `status`).
fn trace_reason(
    laptop: &Laptop,
    decision: &Decision,
    telemetry: &claude_settings::Telemetry,
    wiring: Option<Wiring>,
) -> Option<TraceReason> {
    let Some(device) = &laptop.device else {
        return Some(TraceReason::NotLinked);
    };
    if *decision != Decision::Through {
        return Some(TraceReason::NotThrough);
    }
    match &device.shell_telemetry {
        Some(names) if !names.is_empty() => return Some(TraceReason::InShell(names.clone())),
        _ => {}
    }
    if !telemetry.theirs.is_empty() {
        return Some(TraceReason::InSettings {
            file: laptop.folder.settings(),
            names: telemetry.theirs.clone(),
        });
    }
    if device.shell_telemetry.is_none() {
        return Some(TraceReason::NoShellCheck);
    }
    // The service's wiring already says Personal: Warden gives a Personal device no target. The kind in `device.json`
    // is the one login saw and is never updated, so only `status`, which can't see the wiring, reads a kind, and it
    // puts Warden's there when Warden answered (`traces_line`).
    match wiring {
        None if device.kind == DeviceKind::Personal => Some(TraceReason::Personal),
        None => Some(TraceReason::ServiceUnknown),
        Some(wiring) if !wiring.target => Some(TraceReason::NoTarget),
        Some(wiring) if !wiring.relay_bound => Some(TraceReason::NoRelay),
        Some(_) => None,
    }
}

/// What `apply` would do, from what `device.json` and the routed folder's settings say now.
struct Plan {
    decision: Decision,
    /// The routed folder; `None` when `device.json` can't be read.
    folder: Option<ClaudeFolder>,
    /// `Some(true)` to add Guard Local's base URL, `Some(false)` to take it out, `None` to leave the file.
    add: Option<bool>,
    /// The same, for Guard Local's trace variables.
    traces: Option<bool>,
    not_sent: Option<TraceReason>,
}

impl Plan {
    fn now(paths: &Paths, health: &Health, wiring: Wiring) -> Plan {
        let laptop = match Laptop::now(paths) {
            Ok(laptop) => laptop,
            Err(reason) => {
                return Plan {
                    decision: Decision::NotThrough(reason),
                    folder: None,
                    add: None,
                    traces: None,
                    not_sent: None,
                };
            }
        };
        let settings = claude_settings::base_url(&laptop.folder);
        let decision = laptop.decide(health, &settings);
        let add = match (&decision, &settings) {
            (Decision::Through, Ok(None)) => Some(true),
            (Decision::NotThrough(_), settings) if holds_ours(settings) => Some(false),
            _ => None,
        };
        // A file whose telemetry can't be read is left as it is: the base URL's decision says why.
        let (traces, not_sent) = match claude_settings::telemetry(&laptop.folder) {
            Ok(telemetry) => {
                let not_sent = trace_reason(&laptop, &decision, &telemetry, Some(wiring));
                let traces = match &not_sent {
                    None if !telemetry.all_ours => Some(true),
                    Some(_) if telemetry.ours_to_take => Some(false),
                    _ => None,
                };
                (traces, not_sent)
            }
            Err(_) => (None, None),
        };
        Plan {
            decision,
            folder: Some(laptop.folder),
            add,
            traces,
            not_sent,
        }
    }

    /// The plan, as `Applied` with `change` and `traces`.
    fn applied(self, change: Change, traces: Change) -> Applied {
        Applied {
            decision: self.decision,
            change,
            traces,
            not_sent: self.not_sent,
            file: self.folder.map(|folder| folder.settings()),
        }
    }
}

/// `apply` with no Langfuse target or relay yet, as at the service's start: Guard Local's trace variables come out.
pub fn apply(paths: &Paths, health: &Health) -> Applied {
    apply_wired(paths, health, Wiring::default())
}

/// Decides (`decide_now`), then writes Guard Local's base URL into user settings, or takes it out, to match, under the
/// install lock, so a login writing its hook at the same time doesn't lose it; then Guard Local's trace variables, in
/// only while the decision is through SafeAgents, the service's `wiring` holds a Langfuse target and a listening
/// relay, and nothing keeps them out (`TraceReason`). Only its own values are ever taken out. A file it can't add the
/// base URL to makes the decision `CantChange`, saying why; one it can't take its values out of keeps the decision's
/// reason, and the change says why.
pub fn apply_wired(paths: &Paths, health: &Health, wiring: Wiring) -> Applied {
    apply_waiting(paths, health, wiring, LOCK_WAIT)
}

/// `apply_wired`, waiting up to `wait` for the lock: the tests wait for none.
fn apply_waiting(paths: &Paths, health: &Health, wiring: Wiring, wait: Duration) -> Applied {
    let first = Plan::now(paths, health, wiring);
    if first.add.is_none() && first.traces.is_none() {
        return first.applied(Change::None, Change::None);
    }
    let Ok(_lock) = lock_within(paths, wait) else {
        let busy = |planned: Option<bool>| planned.map_or(Change::None, |_| Change::Busy);
        let (change, traces) = (busy(first.add), busy(first.traces));
        return first.applied(change, traces);
    };
    // Read again now the lock is held: a login that held it may have moved the routed folder, so the file read first
    // may be the one it just left (#930 review).
    let mut plan = Plan::now(paths, health, wiring);
    let Some(folder) = plan.folder.clone() else {
        return plan.applied(Change::None, Change::None);
    };
    let change = match plan.add {
        Some(true) => match claude_settings::add_base_url(&folder) {
            Ok(added) => changed(added, Change::Added),
            Err(why) => {
                plan.decision = Decision::NotThrough(Reason::CantChange {
                    file: folder.settings(),
                    why,
                });
                plan.not_sent = Some(TraceReason::NotThrough);
                Change::None
            }
        },
        Some(false) => match claude_settings::remove_base_url(&folder) {
            Ok(removed) => changed(removed, Change::Removed),
            Err(why) => Change::NotRemoved(why),
        },
        None => Change::None,
    };
    let traces = match plan.traces {
        // Never beside a base URL that couldn't be written.
        Some(true) if plan.decision != Decision::Through => Change::None,
        Some(true) => match claude_settings::add_trace_variables(&folder) {
            Ok(added) => changed(added, Change::Added),
            Err(why) => Change::NotAdded(why),
        },
        Some(false) => match claude_settings::remove_trace_variables(&folder) {
            Ok(removed) => changed(removed, Change::Removed),
            Err(why) => Change::NotRemoved(why),
        },
        None => Change::None,
    };
    plan.applied(change, traces)
}

/// `change` when the file was written, `Change::None` when it already matched.
fn changed(written: bool, change: Change) -> Change {
    if written { change } else { Change::None }
}

/// `file` as a line names it: the path, or Claude Code's settings when no folder is known.
pub fn shown_file(file: Option<&Path>) -> String {
    file.map_or_else(
        || "Claude Code's settings".to_owned(),
        |file| file.display().to_string(),
    )
}

/// The install lock, waiting up to `wait` for it; `Err` when another run still holds it. A lock that can't be taken at
/// all (no `flock`, a state folder it can't make) isn't waited for: the change goes ahead without it, as `login` and
/// `uninstall` do.
fn lock_within(paths: &Paths, wait: Duration) -> Result<Option<InstallLock>, LockError> {
    match InstallLock::take_waiting(paths, wait) {
        Ok(lock) => Ok(Some(lock)),
        Err(LockError::Failed(_)) => Ok(None),
        Err(LockError::AnotherRun) => Err(LockError::AnotherRun),
    }
}

/// `apply` for the supervisor, which runs it each time SafeAgents' health changes and while it runs: it says each
/// change, each new decision, and each new problem with the file, once, not on every re-check.
pub struct Applier {
    paths: Paths,
    wiring: TraceWiring,
    wait: Duration,
    said: Option<Decision>,
    said_problem: Option<String>,
    said_traces_problem: Option<String>,
}

impl Applier {
    /// An `Applier` reading the Langfuse round's `wiring` on each apply.
    pub fn new(paths: &Paths, wiring: TraceWiring) -> Applier {
        Applier::waiting(paths, wiring, LOCK_WAIT)
    }

    /// An `Applier` waiting up to `wait` for the lock: the tests wait for none.
    fn waiting(paths: &Paths, wiring: TraceWiring, wait: Duration) -> Applier {
        Applier {
            paths: paths.clone(),
            wiring,
            wait,
            said: None,
            said_problem: None,
            said_traces_problem: None,
        }
    }

    /// Applies the decision for `health`, and gives back the lines for the log there's something new to say in: the
    /// decision and any change, then a problem with the file on a line of its own; then the same for Claude Code's
    /// traces, which are said only when Guard Local's trace variables change.
    pub fn apply(&mut self, health: &Health) -> Vec<String> {
        let Applied {
            decision,
            change,
            traces,
            not_sent,
            file,
        } = apply_waiting(&self.paths, health, self.wiring.now(), self.wait);
        let file = shown_file(file.as_deref());
        let model_calls_busy = change == Change::Busy;
        let mut lines = Vec::new();
        match change {
            Change::Added => lines.push(format!(
                "Claude Code's model calls: {decision}; added ANTHROPIC_BASE_URL to {file}"
            )),
            Change::Removed => lines.push(format!(
                "Claude Code's model calls: {decision}; took Guard Local's ANTHROPIC_BASE_URL out of {file}"
            )),
            _ if self.said.as_ref() == Some(&decision) => {}
            _ => lines.push(format!("Claude Code's model calls: {decision}")),
        }
        self.said = Some(decision);
        let problem = match change {
            Change::NotRemoved(why) => Some(format!(
                "Claude Code's model calls: couldn't take Guard Local's ANTHROPIC_BASE_URL out: {why}"
            )),
            Change::Busy => Some(format!(
                "Claude Code's model calls: left {file} as it is for now: {}",
                crate::lock::RUNNING
            )),
            _ => None,
        };
        if problem.is_some() && problem != self.said_problem {
            lines.extend(problem.clone());
        }
        self.said_problem = problem;
        let state = not_sent.map_or_else(traces_sent, |why| format!("not sent: {why}"));
        let problem = match traces {
            Change::Added => {
                lines.push(format!(
                    "Claude Code's traces: {state}; added Guard Local's trace variables to {file}"
                ));
                None
            }
            Change::Removed => {
                lines.push(format!(
                    "Claude Code's traces: {state}; took Guard Local's trace variables out of {file}"
                ));
                None
            }
            Change::NotAdded(why) => Some(format!(
                "Claude Code's traces: couldn't add Guard Local's trace variables: {why}"
            )),
            Change::NotRemoved(why) => Some(format!(
                "Claude Code's traces: couldn't take Guard Local's trace variables out: {why}"
            )),
            // The model calls' line says it when both wait.
            Change::Busy if !model_calls_busy => Some(format!(
                "Claude Code's traces: left {file} as it is for now: {}",
                crate::lock::RUNNING
            )),
            Change::Busy | Change::None => None,
        };
        if problem.is_some() && problem != self.said_traces_problem {
            lines.extend(problem.clone());
        }
        self.said_traces_problem = problem;
        lines
    }
}

/// The shell's `ANTHROPIC_BASE_URL` as `login` keeps it: its origin (`origin`), or `None` for no value, an empty one,
/// or Guard Local's own (`safeagents::is_base_url`). A value equal to the one in user settings still counts (#950): a
/// proxy the developer set in both places is theirs, and a login run inside a Claude Code session, which inherits
/// settings' `env`, keeps Guard Local out of the path until the next login from a shell without it. A value that isn't
/// valid UTF-8 is set and not a URL (#964), never converted lossily, whose U+FFFD could still parse to some origin.
pub fn shell_base_url(value: Option<&OsStr>) -> Option<String> {
    let value = value.filter(|value| !value.is_empty())?;
    let Some(value) = value.to_str() else {
        return Some(NOT_A_URL.to_owned());
    };
    (!safeagents::is_base_url(value)).then(|| origin(value))
}

/// A base URL's scheme, host and port, with any `user:password@`, path, query and fragment left out, as a proxy URL
/// can carry a credential in any of them; `NOT_A_URL` for one that isn't a URL with a host.
pub fn origin(value: &str) -> String {
    let Ok(url) = url::Url::parse(value) else {
        return NOT_A_URL.to_owned();
    };
    let Some(host) = url.host_str() else {
        return NOT_A_URL.to_owned();
    };
    match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OURS: &str = "http://127.0.0.1:8899";
    const FILE: &str = "/home/dev/.claude/settings.json";

    fn not_running() -> Health {
        Health::NotRunning {
            reason: "it exited (exit status: 1); trying again in 2s".to_owned(),
        }
    }

    fn not_through(reason: Reason) -> Decision {
        Decision::NotThrough(reason)
    }

    #[test]
    fn decide_is_through_safeagents_only_when_linked_running_and_no_other_base_url_is_set() {
        let in_shell = || {
            not_through(Reason::InShell {
                origin: "http://127.0.0.1:8787".to_owned(),
            })
        };
        let in_settings = |origin: &str| {
            not_through(Reason::InSettings {
                file: PathBuf::from(FILE),
                origin: origin.to_owned(),
            })
        };
        let shell = Some("http://127.0.0.1:8787");
        let theirs = "https://dev:pw@proxy.example:8443/v1";
        // (linked, health, shell base URL, settings base URL) → decision
        type Row<'a> = (
            bool,
            Health,
            Option<&'a str>,
            Result<Option<&'a str>, &'a str>,
            Decision,
        );
        let rows: Vec<Row> = vec![
            (true, Health::Running, None, Ok(None), Decision::Through),
            (
                true,
                Health::Running,
                None,
                Ok(Some(OURS)),
                Decision::Through,
            ),
            (
                false,
                Health::Running,
                None,
                Ok(None),
                not_through(Reason::NotLinked),
            ),
            (
                false,
                Health::Running,
                None,
                Ok(Some(OURS)),
                not_through(Reason::NotLinked),
            ),
            (
                false,
                not_running(),
                shell,
                Ok(Some(theirs)),
                not_through(Reason::NotLinked),
            ),
            (
                true,
                Health::Starting,
                None,
                Ok(None),
                not_through(Reason::NotRunning),
            ),
            (
                true,
                not_running(),
                None,
                Ok(None),
                not_through(Reason::NotRunning),
            ),
            (
                true,
                not_running(),
                None,
                Ok(Some(OURS)),
                not_through(Reason::NotRunning),
            ),
            (
                true,
                not_running(),
                shell,
                Err("why"),
                not_through(Reason::NotRunning),
            ),
            (true, Health::Running, shell, Ok(None), in_shell()),
            (true, Health::Running, shell, Ok(Some(OURS)), in_shell()),
            (true, Health::Running, shell, Ok(Some(theirs)), in_shell()),
            (true, Health::Running, shell, Err("why"), in_shell()),
            (
                true,
                Health::Running,
                Some(NOT_A_URL),
                Ok(None),
                not_through(Reason::InShell {
                    origin: NOT_A_URL.to_owned(),
                }),
            ),
            (
                true,
                Health::Running,
                None,
                Ok(Some(theirs)),
                in_settings("https://proxy.example:8443"),
            ),
            // #985: Guard Local's own with a trailing `/` is still its own; `localhost` isn't.
            (
                true,
                Health::Running,
                None,
                Ok(Some("http://127.0.0.1:8899/")),
                Decision::Through,
            ),
            (true, Health::Running, None, Ok(Some("")), Decision::Through),
            (
                true,
                Health::Running,
                None,
                Ok(Some("not a url")),
                in_settings(NOT_A_URL),
            ),
            (
                true,
                Health::Running,
                None,
                Err("its \"env\" isn't an object of strings"),
                not_through(Reason::CantChange {
                    file: PathBuf::from(FILE),
                    why: "its \"env\" isn't an object of strings".to_owned(),
                }),
            ),
        ];
        for (linked, health, shell, settings, expected) in rows {
            assert_eq!(
                decide(linked, &health, shell, Path::new(FILE), settings),
                expected,
                "linked {linked}, {health:?}, shell {shell:?}, settings {settings:?}"
            );
        }
    }

    #[test]
    fn each_decision_reads_as_status_says_it() {
        let file = PathBuf::from(FILE);
        let said = [
            (
                Decision::Through,
                "through SafeAgents (http://127.0.0.1:8899)",
            ),
            (
                not_through(Reason::NotLinked),
                "not through SafeAgents: this laptop isn't linked: run guard-local login",
            ),
            (
                not_through(Reason::NotRunning),
                "not through SafeAgents: SafeAgents isn't running",
            ),
            (
                not_through(Reason::InShell {
                    origin: "http://127.0.0.1:8787".to_owned(),
                }),
                "not through SafeAgents: ANTHROPIC_BASE_URL is set in your shell (http://127.0.0.1:8787), so Guard \
                 Local stays out of the way",
            ),
            (
                not_through(Reason::InSettings {
                    file: file.clone(),
                    origin: "https://proxy.example".to_owned(),
                }),
                "not through SafeAgents: ANTHROPIC_BASE_URL is set in /home/dev/.claude/settings.json \
                 (https://proxy.example), so Guard Local stays out of the way",
            ),
            (
                not_through(Reason::CantChange {
                    file,
                    why: "it isn't JSON".to_owned(),
                }),
                "not through SafeAgents: /home/dev/.claude/settings.json can't be changed: it isn't JSON",
            ),
        ];
        for (decision, line) in said {
            assert_eq!(decision.to_string(), line);
        }
    }

    #[test]
    fn the_origin_keeps_scheme_host_and_port_only() {
        for (value, expected) in [
            ("http://127.0.0.1:8787", "http://127.0.0.1:8787"),
            ("http://127.0.0.1:8787/", "http://127.0.0.1:8787"),
            (
                "https://dev:hunter2@proxy.example:8443/v1?key=abc#x",
                "https://proxy.example:8443",
            ),
            (
                "https://token@proxy.example/anthropic",
                "https://proxy.example",
            ),
            ("HTTPS://Proxy.Example:443/", "https://proxy.example"),
            ("http://[::1]:8080/v1", "http://[::1]:8080"),
            ("proxy.example:8080", NOT_A_URL),
            ("127.0.0.1:8787", NOT_A_URL),
            ("not a url", NOT_A_URL),
            ("", NOT_A_URL),
        ] {
            assert_eq!(origin(value), expected, "{value}");
        }
    }

    #[test]
    fn the_shell_base_url_is_none_when_unset_empty_or_guard_locals_own() {
        let shell_base_url_of = |value: &str| shell_base_url(Some(OsStr::new(value)));
        assert_eq!(shell_base_url(None), None);
        assert_eq!(shell_base_url_of(""), None);
        assert_eq!(shell_base_url_of(OURS), None);
        assert_eq!(shell_base_url_of("http://127.0.0.1:8899/"), None, "#985");
        assert_eq!(
            shell_base_url_of("http://localhost:8899").as_deref(),
            Some("http://localhost:8899")
        );
        assert_eq!(
            shell_base_url_of("http://u:p@127.0.0.1:8787/x").as_deref(),
            Some("http://127.0.0.1:8787")
        );
        assert_eq!(shell_base_url_of("junk").as_deref(), Some(NOT_A_URL));
    }

    #[test]
    fn a_shell_base_url_that_is_not_valid_utf8_is_set_and_not_a_url() {
        // #964: never read as unset, and never converted lossily, whose U+FFFD could still parse to an origin.
        use std::os::unix::ffi::OsStrExt;
        for bytes in [&b"\xff"[..], b"http://127.0.0.1:8787/\xff"] {
            assert_eq!(
                shell_base_url(Some(OsStr::from_bytes(bytes))).as_deref(),
                Some(NOT_A_URL),
                "{bytes:?}"
            );
        }
    }

    #[test]
    fn a_base_url_that_is_not_a_url_reads_not_a_url_on_the_shell_and_settings_lines() {
        // #950: not `(set (not a URL))`, though device.json keeps `NOT_A_URL` as it is.
        for reason in [
            Reason::InShell {
                origin: NOT_A_URL.to_owned(),
            },
            Reason::InSettings {
                file: PathBuf::from(FILE),
                origin: NOT_A_URL.to_owned(),
            },
        ] {
            let line = reason.to_string();
            assert!(line.contains(" (not a URL)"), "{line}");
            assert!(!line.contains("(set (not a URL))"), "{line}");
        }
        assert_eq!(
            Reason::InShell {
                origin: NOT_A_URL.to_owned()
            }
            .to_string(),
            "ANTHROPIC_BASE_URL is set in your shell (not a URL), so Guard Local stays out of the way"
        );
    }

    struct Laptop {
        _dir: tempfile::TempDir,
        paths: Paths,
    }

    fn laptop(linked: bool, shell_base_url: Option<&str>, settings: Option<&str>) -> Laptop {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().join("home")).unwrap();
        std::fs::create_dir_all(paths.root()).unwrap();
        if linked {
            LinkedDevice {
                device_id: "dev_1".to_owned(),
                kind: crate::device_api::DeviceKind::Company,
                team: "org_test".to_owned(),
                shell_base_url: shell_base_url.map(str::to_owned),
                claude_config_dir: None,
                shell_telemetry: Some(Vec::new()),
            }
            .save(&paths)
            .unwrap();
        }
        if let Some(settings) = settings {
            std::fs::create_dir_all(paths.claude_dir()).unwrap();
            std::fs::write(paths.claude_settings(), settings).unwrap();
        }
        Laptop { _dir: dir, paths }
    }

    impl Laptop {
        fn settings(&self) -> String {
            std::fs::read_to_string(self.paths.claude_settings()).unwrap_or_default()
        }

        fn base_url(&self) -> Option<String> {
            claude_settings::base_url(&self.paths.default_claude_folder()).unwrap()
        }

        /// Logs in again from `CLAUDE_CONFIG_DIR` `dir`, keeping the rest of `device.json` as it is.
        fn route(&self, dir: &Path) {
            let mut device = LinkedDevice::load(&self.paths).unwrap().unwrap();
            device.claude_config_dir = Some(dir.to_path_buf());
            device.save(&self.paths).unwrap();
        }
    }

    /// The text of `folder`'s settings file, empty when there's none.
    fn settings_in(folder: &Path) -> String {
        std::fs::read_to_string(folder.join("settings.json")).unwrap_or_default()
    }

    #[test]
    fn apply_writes_and_takes_out_the_base_url_in_the_routed_folder_only() {
        let laptop = laptop(true, None, Some("{\"model\": \"opus\"}"));
        let work = laptop.paths.root().join(".claude-work");
        laptop.route(&work);

        let applied = apply(&laptop.paths, &Health::Running);

        assert_eq!(applied.change, Change::Added);
        assert_eq!(applied.file, Some(work.join("settings.json")));
        assert!(settings_in(&work).contains(OURS), "{}", settings_in(&work));
        assert_eq!(laptop.settings(), "{\"model\": \"opus\"}", "the default's");

        let applied = apply(&laptop.paths, &not_running());

        assert_eq!(applied.change, Change::Removed);
        assert!(!settings_in(&work).contains(OURS), "{}", settings_in(&work));
    }

    #[test]
    fn a_base_url_in_the_routed_folders_settings_is_in_settings_naming_that_file() {
        let laptop = laptop(true, None, None);
        let work = laptop.paths.root().join(".claude-work");
        laptop.route(&work);
        std::fs::create_dir_all(&work).unwrap();
        std::fs::write(
            work.join("settings.json"),
            "{\"env\": {\"ANTHROPIC_BASE_URL\": \"https://gateway.example.com/v1\"}}",
        )
        .unwrap();

        assert_eq!(
            decide_now(&laptop.paths, &Health::Running),
            not_through(Reason::InSettings {
                file: work.join("settings.json"),
                origin: "https://gateway.example.com".to_owned(),
            })
        );
    }

    #[test]
    fn a_login_from_another_folder_moves_the_next_apply_there_with_the_same_paths() {
        let laptop = laptop(true, None, None);
        let mut applier = Applier::waiting(&laptop.paths, TraceWiring::default(), Duration::ZERO);
        applier.apply(&Health::Running);
        assert_eq!(laptop.base_url().as_deref(), Some(OURS));

        let work = laptop.paths.root().join(".claude-work");
        laptop.route(&work);
        let lines = applier.apply(&Health::Running);

        assert!(settings_in(&work).contains(OURS), "{}", settings_in(&work));
        let file = work.join("settings.json").display().to_string();
        assert!(lines.iter().any(|line| line.contains(&file)), "{lines:?}");
    }

    #[test]
    fn a_login_that_moves_the_folder_while_apply_waits_for_the_lock_gets_the_base_url_in_the_new_one()
     {
        // #930 review: apply read device.json before the lock; a login holding it moved the routed folder.
        let laptop = laptop(true, None, Some("{}"));
        let held = InstallLock::take(&laptop.paths).unwrap();
        let paths = laptop.paths.clone();
        let applying = std::thread::spawn(move || {
            apply_waiting(
                &paths,
                &Health::Running,
                Wiring::default(),
                Duration::from_secs(10),
            )
        });
        // Long enough for apply to read device.json and wait for the lock.
        std::thread::sleep(Duration::from_millis(300));
        let work = laptop.paths.root().join(".claude-work");
        laptop.route(&work);
        drop(held);

        let applied = applying.join().unwrap();

        assert_eq!(applied.change, Change::Added);
        assert_eq!(applied.file, Some(work.join("settings.json")));
        assert!(settings_in(&work).contains(OURS), "{}", settings_in(&work));
        assert_eq!(laptop.settings(), "{}", "the folder login left");
    }

    #[test]
    fn a_device_json_it_cannot_read_changes_no_settings_file() {
        // #930 review: not the default folder's, which may not be the one login routed.
        let laptop = laptop(true, None, Some(&ours()));
        std::fs::write(laptop.paths.device_file(), "not json").unwrap();
        for health in [Health::Running, not_running()] {
            let applied = apply(&laptop.paths, &health);

            assert_eq!(applied.change, Change::None, "{applied:?}");
            assert_eq!(applied.file, None);
            assert!(
                matches!(
                    &applied.decision,
                    Decision::NotThrough(Reason::DeviceUnreadable { why }) if why.contains("device.json")
                ),
                "{applied:?}"
            );
            assert_eq!(laptop.base_url().as_deref(), Some(OURS));
        }
    }

    fn ours() -> String {
        format!("{{\"env\": {{\"ANTHROPIC_BASE_URL\": \"{OURS}\"}}}}")
    }

    #[test]
    fn apply_adds_guard_locals_base_url_while_running_and_takes_it_out_when_not() {
        let laptop = laptop(true, None, Some("{\"model\": \"opus\"}"));

        let applied = apply(&laptop.paths, &Health::Running);
        assert_eq!(
            applied,
            Applied {
                decision: Decision::Through,
                change: Change::Added,
                traces: Change::None,
                not_sent: Some(TraceReason::NoTarget),
                file: Some(laptop.paths.claude_settings()),
            }
        );
        assert_eq!(laptop.base_url().as_deref(), Some(OURS));
        assert_eq!(apply(&laptop.paths, &Health::Running).change, Change::None);

        let applied = apply(&laptop.paths, &not_running());
        assert_eq!(
            applied,
            Applied {
                decision: not_through(Reason::NotRunning),
                change: Change::Removed,
                traces: Change::None,
                not_sent: Some(TraceReason::NotThrough),
                file: Some(laptop.paths.claude_settings()),
            }
        );
        assert_eq!(laptop.base_url(), None);
        assert!(laptop.settings().contains("opus"));
    }

    #[test]
    fn apply_leaves_the_file_for_this_round_while_another_run_holds_the_lock() {
        // #925 review: a login's hook, written under the lock, isn't lost to a re-check writing beside it.
        for (linked, settings, health, after) in [
            (true, "{}".to_owned(), Health::Running, Change::Added),
            (false, ours(), Health::Running, Change::Removed),
        ] {
            let laptop = laptop(linked, None, Some(&settings));
            let held = InstallLock::take(&laptop.paths).unwrap();

            let applied = apply_waiting(&laptop.paths, &health, Wiring::default(), Duration::ZERO);

            assert_eq!(applied.change, Change::Busy, "{settings}");
            assert_eq!(laptop.settings(), settings);
            drop(held);
            assert_eq!(
                apply_waiting(&laptop.paths, &health, Wiring::default(), Duration::ZERO).change,
                after
            );
        }
    }

    #[test]
    fn apply_waits_for_a_lock_another_run_lets_go_of_within_its_wait() {
        let laptop = laptop(false, None, Some(&ours()));
        let held = InstallLock::take(&laptop.paths).unwrap();
        let letting_go = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            drop(held);
        });

        let applied = apply_waiting(
            &laptop.paths,
            &Health::Running,
            Wiring::default(),
            Duration::from_secs(10),
        );

        letting_go.join().unwrap();
        assert_eq!(applied.change, Change::Removed);
        assert_eq!(laptop.base_url(), None);
    }

    #[test]
    fn apply_with_nothing_to_change_does_not_wait_for_the_lock() {
        let laptop = laptop(true, None, Some(&ours()));
        let _held = InstallLock::take(&laptop.paths).unwrap();
        let started = std::time::Instant::now();

        let applied = apply_waiting(
            &laptop.paths,
            &Health::Running,
            Wiring::default(),
            Duration::from_secs(10),
        );

        assert_eq!(applied.change, Change::None);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_removal_that_fails_keeps_the_decisions_reason_and_says_why_apart() {
        use std::os::unix::fs::PermissionsExt;
        let laptop = laptop(false, None, Some(&ours()));
        let file = laptop.paths.claude_settings();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o444)).unwrap();

        let applied = apply(&laptop.paths, &Health::Running);

        assert_eq!(applied.decision, not_through(Reason::NotLinked));
        let Change::NotRemoved(why) = applied.change else {
            panic!("{applied:?}");
        };
        assert!(why.contains("isn't writable"), "{why}");
        assert_eq!(laptop.base_url().as_deref(), Some(OURS));
    }

    #[test]
    fn apply_on_a_laptop_not_linked_or_with_a_shell_base_url_takes_guard_locals_out() {
        let ours = format!("{{\"env\": {{\"ANTHROPIC_BASE_URL\": \"{OURS}\"}}}}");
        for (laptop, reason) in [
            (laptop(false, None, Some(&ours)), Reason::NotLinked),
            (
                laptop(true, Some("http://127.0.0.1:8787"), Some(&ours)),
                Reason::InShell {
                    origin: "http://127.0.0.1:8787".to_owned(),
                },
            ),
        ] {
            let applied = apply(&laptop.paths, &Health::Running);
            assert_eq!(applied.decision, not_through(reason));
            assert_eq!(applied.change, Change::Removed);
            assert_eq!(laptop.base_url(), None);
        }
    }

    #[test]
    fn an_empty_base_url_in_user_settings_counts_as_none_and_apply_writes_guard_locals_over_it() {
        // #950: as an empty one in the shell does.
        let laptop = laptop(
            true,
            None,
            Some("{\"env\":{\"ANTHROPIC_BASE_URL\":\"\",\"OTHER\":\"1\"}}"),
        );

        assert_eq!(
            decide_now(&laptop.paths, &Health::Running),
            Decision::Through
        );
        let applied = apply(&laptop.paths, &Health::Running);

        assert_eq!(
            applied,
            Applied {
                decision: Decision::Through,
                change: Change::Added,
                traces: Change::None,
                not_sent: Some(TraceReason::NoTarget),
                file: Some(laptop.paths.claude_settings()),
            }
        );
        let settings: serde_json::Value = serde_json::from_str(&laptop.settings()).unwrap();
        assert_eq!(
            settings,
            serde_json::json!({"env": {"ANTHROPIC_BASE_URL": OURS, "OTHER": "1"}})
        );
        safeagents::write_health(&safeagents::Layout::new(&laptop.paths), &Health::Running)
            .unwrap();
        assert_eq!(
            status_line(&laptop.paths, true),
            format!("through SafeAgents ({OURS})")
        );
    }

    /// Guard Local's own base URL as a person or another tool may have spelled it (#985), beside another `env` key.
    const OURS_WITH_A_SLASH: &str =
        "{\"env\": {\"ANTHROPIC_BASE_URL\": \"http://127.0.0.1:8899/\", \"OTHER\": \"1\"}}";

    #[test]
    fn apply_takes_guard_locals_base_url_with_a_trailing_slash_out_when_safeagents_is_not_running()
    {
        let laptop = laptop(true, None, Some(OURS_WITH_A_SLASH));

        let applied = apply(&laptop.paths, &not_running());

        assert_eq!(
            applied,
            Applied {
                decision: not_through(Reason::NotRunning),
                change: Change::Removed,
                traces: Change::None,
                not_sent: Some(TraceReason::NotThrough),
                file: Some(laptop.paths.claude_settings()),
            }
        );
        let settings: serde_json::Value = serde_json::from_str(&laptop.settings()).unwrap();
        assert_eq!(settings, serde_json::json!({"env": {"OTHER": "1"}}));
    }

    #[test]
    fn apply_leaves_another_base_url_in_the_settings_as_it_is() {
        let text = "{\"env\": {\"ANTHROPIC_BASE_URL\": \"http://127.0.0.1:8787/v1\"}}";
        let laptop = laptop(true, None, Some(text));

        let applied = apply(&laptop.paths, &Health::Running);

        assert_eq!(
            applied.decision,
            not_through(Reason::InSettings {
                file: laptop.paths.claude_settings(),
                origin: "http://127.0.0.1:8787".to_owned(),
            })
        );
        assert_eq!(applied.change, Change::None);
        assert_eq!(laptop.settings(), text);
    }

    #[test]
    fn apply_to_a_file_it_cannot_change_says_so_and_leaves_it() {
        use std::os::unix::fs::PermissionsExt;
        let laptop = laptop(true, None, Some("{}"));
        let file = laptop.paths.claude_settings();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o444)).unwrap();

        let applied = apply(&laptop.paths, &Health::Running);

        let Decision::NotThrough(Reason::CantChange { file: named, why }) = applied.decision else {
            panic!("{applied:?}");
        };
        assert_eq!(named, file);
        assert!(why.contains("isn't writable"), "{why}");
        assert_eq!(laptop.settings(), "{}");
    }

    #[test]
    fn the_applier_says_each_change_and_each_new_decision_once() {
        let laptop = laptop(true, None, None);
        let mut applier = Applier::new(&laptop.paths, TraceWiring::default());
        let file = laptop.paths.claude_settings().display().to_string();

        assert_eq!(
            applier.apply(&Health::Starting),
            ["Claude Code's model calls: not through SafeAgents: SafeAgents isn't running"]
        );
        assert!(applier.apply(&Health::Starting).is_empty());
        assert_eq!(
            applier.apply(&Health::Running),
            [format!(
                "Claude Code's model calls: through SafeAgents ({OURS}); added ANTHROPIC_BASE_URL to {file}"
            )]
        );
        assert!(applier.apply(&Health::Running).is_empty(), "a re-check");
        assert_eq!(
            applier.apply(&not_running()),
            [format!(
                "Claude Code's model calls: not through SafeAgents: SafeAgents isn't running; took Guard Local's \
                 ANTHROPIC_BASE_URL out of {file}"
            )]
        );
        assert!(applier.apply(&not_running()).is_empty());
    }

    #[test]
    fn the_applier_says_a_removal_it_could_not_make_once_on_a_line_of_its_own() {
        use std::os::unix::fs::PermissionsExt;
        let laptop = laptop(false, None, Some(&ours()));
        let file = laptop.paths.claude_settings();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o444)).unwrap();
        let mut applier = Applier::new(&laptop.paths, TraceWiring::default());

        assert_eq!(
            applier.apply(&Health::Running),
            [
                "Claude Code's model calls: not through SafeAgents: this laptop isn't linked: run guard-local login"
                    .to_owned(),
                format!(
                    "Claude Code's model calls: couldn't take Guard Local's ANTHROPIC_BASE_URL out: {} isn't \
                     writable by its owner (mode 444)",
                    file.display()
                ),
            ]
        );
        assert!(applier.apply(&Health::Running).is_empty(), "a re-check");
    }

    #[test]
    fn the_applier_says_once_that_another_run_holds_the_lock_then_the_change_it_makes_after() {
        let laptop = laptop(true, None, None);
        let file = laptop.paths.claude_settings().display().to_string();
        let mut applier = Applier::waiting(&laptop.paths, TraceWiring::default(), Duration::ZERO);
        let held = InstallLock::take(&laptop.paths).unwrap();
        let busy = format!(
            "Claude Code's model calls: left {file} as it is for now: another Guard Local install, uninstall or \
             login is running"
        );

        assert_eq!(
            applier.apply(&Health::Running),
            [
                format!("Claude Code's model calls: through SafeAgents ({OURS})"),
                busy
            ]
        );
        assert!(applier.apply(&Health::Running).is_empty(), "a re-check");
        drop(held);
        assert_eq!(
            applier.apply(&Health::Running),
            [format!(
                "Claude Code's model calls: through SafeAgents ({OURS}); added ANTHROPIC_BASE_URL to {file}"
            )]
        );
    }

    #[test]
    fn status_says_through_only_while_the_file_holds_guard_locals_base_url() {
        let file = Path::new(FILE);
        let readonly = Some(format!("{FILE} isn't writable by its owner (mode 444)"));
        let leftover = format!(
            "sent to SafeAgents ({OURS}) by Guard Local's ANTHROPIC_BASE_URL, still in {FILE}"
        );
        // (decision, the file holds ours, why it can't be written) → status's line
        let rows = [
            (
                Decision::Through,
                true,
                readonly.clone(),
                format!("through SafeAgents ({OURS})"),
            ),
            (
                Decision::Through,
                false,
                readonly,
                format!(
                    "not through SafeAgents: {FILE} can't be changed: {FILE} isn't writable by its owner (mode \
                     444)"
                ),
            ),
            (
                Decision::Through,
                false,
                None,
                format!(
                    "not through SafeAgents yet: Guard Local hasn't written its ANTHROPIC_BASE_URL into {FILE}"
                ),
            ),
            (
                not_through(Reason::NotRunning),
                true,
                None,
                format!(
                    "{leftover}, though SafeAgents isn't running: new Claude Code sessions' model calls fail \
                     until it answers again or Guard Local takes it out"
                ),
            ),
            (
                not_through(Reason::NotLinked),
                true,
                None,
                format!("{leftover}, though this laptop isn't linked: run guard-local login"),
            ),
            (
                not_through(Reason::NotRunning),
                false,
                None,
                format!("not through SafeAgents: SafeAgents isn't running; {OPEN_SESSIONS}"),
            ),
            (
                not_through(Reason::NotLinked),
                false,
                None,
                "not through SafeAgents: this laptop isn't linked: run guard-local login"
                    .to_owned(),
            ),
        ];
        for (decision, holds_ours, cant_write, line) in rows {
            assert_eq!(
                status_said(decision.clone(), holds_ours, cant_write.clone(), file),
                line,
                "{decision:?}, holds ours {holds_ours}, {cant_write:?}"
            );
        }
    }

    #[test]
    fn status_says_through_while_the_file_holds_guard_locals_base_url_with_a_trailing_slash() {
        let laptop = laptop(true, None, Some(OURS_WITH_A_SLASH));
        safeagents::write_health(&safeagents::Layout::new(&laptop.paths), &Health::Running)
            .unwrap();

        assert_eq!(
            status_line(&laptop.paths, true),
            format!("through SafeAgents ({OURS})")
        );
    }

    /// The service's wiring while it holds a Langfuse target and its relay listens.
    const WIRED: Wiring = Wiring {
        target: true,
        relay_bound: true,
    };

    /// Guard Local's trace variables as `env` entries, beside `others`.
    fn env_with_traces(others: serde_json::Value) -> serde_json::Value {
        let mut env = others.as_object().cloned().unwrap_or_default();
        for (name, value) in claude_settings::trace_variables() {
            env.insert(name.to_owned(), value.into());
        }
        serde_json::Value::Object(env)
    }

    impl Laptop {
        /// The settings file, as JSON.
        fn settings_json(&self) -> serde_json::Value {
            serde_json::from_str(&self.settings()).unwrap()
        }

        /// Changes `device.json`'s Device with `change`, keeping the rest as it is.
        fn device(&self, change: impl FnOnce(&mut LinkedDevice)) {
            let mut device = LinkedDevice::load(&self.paths).unwrap().unwrap();
            change(&mut device);
            device.save(&self.paths).unwrap();
        }
    }

    #[test]
    fn a_wired_apply_writes_guard_locals_trace_variables_keeping_every_other_key_and_env_entry() {
        let laptop = laptop(
            true,
            None,
            Some("{\"model\": \"opus\", \"env\": {\"OTHER\": \"1\"}, \"theme\": \"dark\"}"),
        );

        let applied = apply_wired(&laptop.paths, &Health::Running, WIRED);

        assert_eq!(
            applied,
            Applied {
                decision: Decision::Through,
                change: Change::Added,
                traces: Change::Added,
                not_sent: None,
                file: Some(laptop.paths.claude_settings()),
            }
        );
        assert_eq!(
            laptop.settings_json(),
            serde_json::json!({
                "model": "opus",
                "env": {
                    "OTHER": "1",
                    "ANTHROPIC_BASE_URL": OURS,
                    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
                    "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
                    "OTEL_TRACES_EXPORTER": "otlp",
                    "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL": "http/json",
                    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "http://127.0.0.1:8898/v1/traces",
                },
                "theme": "dark",
            })
        );
        let again = apply_wired(&laptop.paths, &Health::Running, WIRED);
        assert_eq!((again.change, again.traces), (Change::None, Change::None));
    }

    #[test]
    fn each_cause_takes_the_trace_variables_out_at_the_next_apply_and_only_guard_locals() {
        let theirs = "https://gateway.example.com/v1";
        // (cause, linked, shell base URL, settings base URL, health, wiring) → why they're out, the base URL after
        type Row<'a> = (
            &'a str,
            bool,
            Option<&'a str>,
            &'a str,
            Health,
            Wiring,
            TraceReason,
            Option<&'a str>,
        );
        let rows: [Row; 6] = [
            (
                "SafeAgents not running",
                true,
                None,
                OURS,
                not_running(),
                WIRED,
                TraceReason::NotThrough,
                None,
            ),
            (
                "not linked",
                false,
                None,
                OURS,
                Health::Running,
                WIRED,
                TraceReason::NotThrough,
                None,
            ),
            (
                "a shell base URL",
                true,
                Some("http://127.0.0.1:8787"),
                OURS,
                Health::Running,
                WIRED,
                TraceReason::NotThrough,
                None,
            ),
            (
                "a settings base URL of the developer's own",
                true,
                None,
                theirs,
                Health::Running,
                WIRED,
                TraceReason::NotThrough,
                Some(theirs),
            ),
            (
                "the relay not bound",
                true,
                None,
                OURS,
                Health::Running,
                Wiring {
                    target: true,
                    relay_bound: false,
                },
                TraceReason::NoRelay,
                Some(OURS),
            ),
            (
                "a round with a definite no",
                true,
                None,
                OURS,
                Health::Running,
                Wiring {
                    target: false,
                    relay_bound: true,
                },
                TraceReason::NoTarget,
                Some(OURS),
            ),
        ];
        for (cause, linked, shell, base_url, health, wiring, why, after) in rows {
            let env =
                env_with_traces(serde_json::json!({"ANTHROPIC_BASE_URL": base_url, "OTHER": "1"}));
            let text = serde_json::json!({"theme": "dark", "env": env}).to_string();
            let laptop = laptop(linked, shell, Some(&text));

            let applied = apply_wired(&laptop.paths, &health, wiring);

            assert_eq!(applied.traces, Change::Removed, "{cause}: {applied:?}");
            let not_sent = if linked { why } else { TraceReason::NotLinked };
            assert_eq!(applied.not_sent, Some(not_sent), "{cause}");
            let mut env = serde_json::json!({"OTHER": "1"});
            if let Some(after) = after {
                env["ANTHROPIC_BASE_URL"] = after.into();
            }
            assert_eq!(
                laptop.settings_json(),
                serde_json::json!({"theme": "dark", "env": env}),
                "{cause}"
            );
        }
    }

    #[test]
    fn a_personal_device_a_shell_with_telemetry_or_no_shell_check_keeps_the_trace_variables_out() {
        let names = vec!["OTEL_EXPORTER_OTLP_HEADERS".to_owned()];
        // A Personal device's profile has `langfuse: null`, a definite no: its round holds no target, whatever
        // `device.json` says of its kind.
        let personal = Wiring {
            target: false,
            relay_bound: true,
        };
        // (what device.json says, the service's wiring) → why they're out
        type Row = (&'static str, fn(&mut LinkedDevice), Wiring, TraceReason);
        let rows: [Row; 3] = [
            (
                "a Personal device",
                |device| device.kind = crate::device_api::DeviceKind::Personal,
                personal,
                TraceReason::NoTarget,
            ),
            (
                "a name login kept from its shell",
                |device| {
                    device.shell_telemetry = Some(vec!["OTEL_EXPORTER_OTLP_HEADERS".to_owned()])
                },
                WIRED,
                TraceReason::InShell(Vec::new()),
            ),
            (
                "a device.json from before login checked the shell",
                |device| device.shell_telemetry = None,
                WIRED,
                TraceReason::NoShellCheck,
            ),
        ];
        for (case, change, wiring, why) in rows {
            let why = match why {
                TraceReason::InShell(_) => TraceReason::InShell(names.clone()),
                why => why,
            };
            // Never added to a file without them.
            let laptop = laptop(true, None, Some("{}"));
            laptop.device(change);

            let applied = apply_wired(&laptop.paths, &Health::Running, wiring);

            assert_eq!(applied.change, Change::Added, "{case}");
            assert_eq!(applied.traces, Change::None, "{case}");
            assert_eq!(applied.not_sent, Some(why.clone()), "{case}");
            assert!(
                !laptop.settings().contains("OTEL_"),
                "{case}: {}",
                laptop.settings()
            );

            // And taken out of a file holding them.
            let text = serde_json::json!({"env": env_with_traces(serde_json::json!({"ANTHROPIC_BASE_URL": OURS}))});
            std::fs::write(laptop.paths.claude_settings(), text.to_string()).unwrap();

            let applied = apply_wired(&laptop.paths, &Health::Running, wiring);

            assert_eq!(applied.traces, Change::Removed, "{case}");
            assert_eq!(applied.not_sent, Some(why), "{case}");
            assert_eq!(
                laptop.settings_json(),
                serde_json::json!({"env": {"ANTHROPIC_BASE_URL": OURS}}),
                "{case}"
            );
        }
    }

    #[test]
    fn a_device_an_admin_switched_to_company_after_a_personal_login_gets_the_trace_variables() {
        // `device.json` keeps the kind login saw, never updated; Warden's Langfuse target says what it is now.
        let laptop = laptop(true, None, Some("{}"));
        laptop.device(|device| device.kind = crate::device_api::DeviceKind::Personal);

        let applied = apply_wired(&laptop.paths, &Health::Running, WIRED);

        assert_eq!(applied.traces, Change::Added, "{applied:?}");
        assert_eq!(applied.not_sent, None);
        assert_eq!(
            laptop.settings_json(),
            serde_json::json!({"env": env_with_traces(serde_json::json!({"ANTHROPIC_BASE_URL": OURS}))})
        );
        // `status` reads the health the service wrote, as the re-check above was given it.
        safeagents::write_health(&safeagents::Layout::new(&laptop.paths), &Health::Running)
            .unwrap();
        assert_eq!(
            traces_line(
                &laptop.paths,
                true,
                Some(crate::device_api::DeviceKind::Company)
            ),
            traces_sent()
        );
    }

    #[test]
    fn telemetry_of_the_developers_own_in_settings_keeps_the_trace_variables_out_and_is_left_as_it_is()
     {
        let text = "{\"env\": {\"OTEL_TRACES_EXPORTER\": \"console\"}}";
        let laptop = laptop(true, None, Some(text));

        let applied = apply_wired(&laptop.paths, &Health::Running, WIRED);

        assert_eq!(applied.traces, Change::None);
        assert_eq!(
            applied.not_sent,
            Some(TraceReason::InSettings {
                file: laptop.paths.claude_settings(),
                names: vec!["OTEL_TRACES_EXPORTER".to_owned()],
            })
        );
        assert_eq!(
            laptop.settings_json(),
            serde_json::json!({"env": {"OTEL_TRACES_EXPORTER": "console", "ANTHROPIC_BASE_URL": OURS}})
        );
    }

    #[test]
    fn the_trace_variables_go_into_the_routed_folder_only_never_the_default_or_another() {
        let laptop = laptop(true, None, Some("{\"model\": \"opus\"}"));
        let work = laptop.paths.root().join(".claude-work");
        let other = laptop.paths.root().join(".claude-other");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join("settings.json"), "{}").unwrap();
        laptop.route(&work);

        let applied = apply_wired(&laptop.paths, &Health::Running, WIRED);

        assert_eq!(applied.traces, Change::Added);
        assert!(
            settings_in(&work).contains("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"),
            "{}",
            settings_in(&work)
        );
        assert_eq!(laptop.settings(), "{\"model\": \"opus\"}", "the default's");
        assert_eq!(settings_in(&other), "{}", "another folder's");
    }

    #[test]
    fn the_applier_says_each_change_to_the_trace_variables_once() {
        let laptop = laptop(true, None, None);
        let file = laptop.paths.claude_settings().display().to_string();
        let mut applier = Applier::waiting(&laptop.paths, TraceWiring::of(WIRED), Duration::ZERO);

        assert_eq!(
            applier.apply(&Health::Running),
            [
                format!(
                    "Claude Code's model calls: through SafeAgents ({OURS}); added ANTHROPIC_BASE_URL to {file}"
                ),
                format!(
                    "Claude Code's traces: to your company's Langfuse, through Guard Local's relay \
                     (http://127.0.0.1:8898); added Guard Local's trace variables to {file}"
                ),
            ]
        );
        assert!(applier.apply(&Health::Running).is_empty(), "a re-check");
        assert_eq!(
            applier.apply(&not_running()),
            [
                format!(
                    "Claude Code's model calls: not through SafeAgents: SafeAgents isn't running; took Guard \
                     Local's ANTHROPIC_BASE_URL out of {file}"
                ),
                format!(
                    "Claude Code's traces: not sent: Claude Code's model calls don't go through SafeAgents (the \
                     `model calls:` line says why); took Guard Local's trace variables out of {file}"
                ),
            ]
        );
        assert!(applier.apply(&not_running()).is_empty());
    }

    #[test]
    fn the_applier_reads_the_wiring_the_langfuse_round_set_on_each_apply() {
        let laptop = laptop(true, None, None);
        let wiring = TraceWiring::of(Wiring {
            target: false,
            relay_bound: true,
        });
        let mut applier = Applier::waiting(&laptop.paths, wiring.clone(), Duration::ZERO);
        applier.apply(&Health::Running);
        assert!(
            !laptop.settings().contains("OTEL_"),
            "{}",
            laptop.settings()
        );

        wiring.set(WIRED);
        let lines = applier.apply(&Health::Running);

        assert!(
            laptop.settings().contains("OTEL_TRACES_EXPORTER"),
            "{}",
            laptop.settings()
        );
        assert_eq!(lines.len(), 1, "{lines:?}");
    }

    #[test]
    fn the_shells_telemetry_is_its_names_sorted_counting_a_value_not_utf8_and_never_a_name_not_utf8()
     {
        use std::os::unix::ffi::OsStringExt;
        let var = |name: &str, value: &str| (OsString::from(name), OsString::from(value));
        let vars = vec![
            var("OTEL_TRACES_EXPORTER", "otlp"),
            var("OTEL_EXPORTER_OTLP_HEADERS", "Authorization=secret-value"),
            var("CLAUDE_CODE_ENABLE_TELEMETRY", "1"),
            var(
                "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
                "http://127.0.0.1:8898/v1/traces",
            ),
            var("OTEL_METRICS_EXPORTER", ""),
            var("PATH", "/usr/bin"),
            (
                OsString::from("OTEL_SERVICE_NAME"),
                OsString::from_vec(vec![0xff]),
            ),
            (
                OsString::from_vec(b"OTEL_\xff".to_vec()),
                OsString::from("x"),
            ),
        ];

        assert_eq!(
            shell_telemetry(vars),
            ["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_SERVICE_NAME"],
            "Guard Local's own values beside its endpoint aren't the developer's"
        );
    }
}
