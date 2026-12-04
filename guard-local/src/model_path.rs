//! Whether Claude Code's model calls go through SafeAgents (spec #562, slice 15b): one decision, from whether the
//! laptop is linked, what SafeAgents' supervisor last said, the `ANTHROPIC_BASE_URL` the shell had at login, and the
//! one in Claude Code's user settings. `apply` makes the settings file match it, `status` shows it, and the supervisor
//! applies it each time SafeAgents' health changes, and again while it runs.

use std::ffi::OsStr;
use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::claude_settings;
use crate::device_file::LinkedDevice;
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

/// Whether user settings, as read, hold Guard Local's own base URL (`safeagents::is_base_url`).
fn holds_ours(settings: &Result<Option<String>, String>) -> bool {
    matches!(settings, Ok(Some(url)) if safeagents::is_base_url(url))
}

/// How long `apply` waits for the install lock (`InstallLock`) before it leaves the file for this round: a login holds
/// it for a moment while it writes its hook; an install or uninstall holds it for its whole run, and an uninstall takes
/// the base URL out itself.
pub const LOCK_WAIT: Duration = Duration::from_millis(500);

/// What `apply` did to the settings file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Change {
    /// Nothing: the file already matched the decision, or can't be read (the decision says why).
    None,
    /// It added Guard Local's base URL.
    Added,
    /// It took Guard Local's base URL out.
    Removed,
    /// Guard Local's base URL is there and should go, but couldn't be taken out: why, naming the file.
    NotRemoved(String),
    /// Another install, uninstall or login held the lock past `LOCK_WAIT`: the file is left for this round.
    Busy,
}

/// What `apply` decided, and what it did to the settings file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Applied {
    pub decision: Decision,
    pub change: Change,
    /// The settings file it read and changed: the routed folder's, as `device.json` named it then; `None` when
    /// `device.json` can't be read, and no file was read or changed.
    pub file: Option<PathBuf>,
}

/// What `apply` would do, from what `device.json` and the routed folder's settings say now.
struct Plan {
    decision: Decision,
    /// The routed folder; `None` when `device.json` can't be read.
    folder: Option<ClaudeFolder>,
    /// `Some(true)` to add Guard Local's base URL, `Some(false)` to take it out, `None` to leave the file.
    add: Option<bool>,
}

impl Plan {
    fn now(paths: &Paths, health: &Health) -> Plan {
        let laptop = match Laptop::now(paths) {
            Ok(laptop) => laptop,
            Err(reason) => {
                return Plan {
                    decision: Decision::NotThrough(reason),
                    folder: None,
                    add: None,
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
        Plan {
            decision,
            folder: Some(laptop.folder),
            add,
        }
    }

    /// The plan, as `Applied` with `change`.
    fn applied(self, change: Change) -> Applied {
        Applied {
            decision: self.decision,
            change,
            file: self.folder.map(|folder| folder.settings()),
        }
    }
}

/// Decides (`decide_now`), then writes Guard Local's base URL into user settings, or takes it out, to match, under the
/// install lock, so a login writing its hook at the same time doesn't lose it. Only its own value is ever taken out.
/// A file it can't add to makes the decision `CantChange`, saying why; one it can't take its value out of keeps the
/// decision's reason, and the change says why.
pub fn apply(paths: &Paths, health: &Health) -> Applied {
    apply_waiting(paths, health, LOCK_WAIT)
}

/// `apply`, waiting up to `wait` for the lock: the tests wait for none.
fn apply_waiting(paths: &Paths, health: &Health, wait: Duration) -> Applied {
    let first = Plan::now(paths, health);
    if first.add.is_none() {
        return first.applied(Change::None);
    }
    let Ok(_lock) = lock_within(paths, wait) else {
        return first.applied(Change::Busy);
    };
    // Read again now the lock is held: a login that held it may have moved the routed folder, so the file read first
    // may be the one it just left (#930 review).
    let plan = Plan::now(paths, health);
    let (Some(add), Some(folder)) = (plan.add, plan.folder.clone()) else {
        return plan.applied(Change::None);
    };
    if add {
        match claude_settings::add_base_url(&folder) {
            Ok(added) => plan.applied(if added { Change::Added } else { Change::None }),
            Err(why) => Plan {
                decision: Decision::NotThrough(Reason::CantChange {
                    file: folder.settings(),
                    why,
                }),
                ..plan
            }
            .applied(Change::None),
        }
    } else {
        let change = match claude_settings::remove_base_url(&folder) {
            Ok(true) => Change::Removed,
            Ok(false) => Change::None,
            Err(why) => Change::NotRemoved(why),
        };
        plan.applied(change)
    }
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
    wait: Duration,
    said: Option<Decision>,
    said_problem: Option<String>,
}

impl Applier {
    pub fn new(paths: &Paths) -> Applier {
        Applier::waiting(paths, LOCK_WAIT)
    }

    /// An `Applier` waiting up to `wait` for the lock: the tests wait for none.
    fn waiting(paths: &Paths, wait: Duration) -> Applier {
        Applier {
            paths: paths.clone(),
            wait,
            said: None,
            said_problem: None,
        }
    }

    /// Applies the decision for `health`, and gives back the lines for the log there's something new to say in: the
    /// decision and any change, then a problem with the file on a line of its own.
    pub fn apply(&mut self, health: &Health) -> Vec<String> {
        let Applied {
            decision,
            change,
            file,
        } = apply_waiting(&self.paths, health, self.wait);
        let file = shown_file(file.as_deref());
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
        let mut applier = Applier::waiting(&laptop.paths, Duration::ZERO);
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
            apply_waiting(&paths, &Health::Running, Duration::from_secs(10))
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

            let applied = apply_waiting(&laptop.paths, &health, Duration::ZERO);

            assert_eq!(applied.change, Change::Busy, "{settings}");
            assert_eq!(laptop.settings(), settings);
            drop(held);
            assert_eq!(
                apply_waiting(&laptop.paths, &health, Duration::ZERO).change,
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

        let applied = apply_waiting(&laptop.paths, &Health::Running, Duration::from_secs(10));

        letting_go.join().unwrap();
        assert_eq!(applied.change, Change::Removed);
        assert_eq!(laptop.base_url(), None);
    }

    #[test]
    fn apply_with_nothing_to_change_does_not_wait_for_the_lock() {
        let laptop = laptop(true, None, Some(&ours()));
        let _held = InstallLock::take(&laptop.paths).unwrap();
        let started = std::time::Instant::now();

        let applied = apply_waiting(&laptop.paths, &Health::Running, Duration::from_secs(10));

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
        let mut applier = Applier::new(&laptop.paths);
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
        let mut applier = Applier::new(&laptop.paths);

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
        let mut applier = Applier::waiting(&laptop.paths, Duration::ZERO);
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
}
