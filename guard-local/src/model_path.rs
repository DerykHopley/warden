//! Whether Claude Code's model calls go through SafeAgents (spec #562, slice 15b): one decision, from whether the
//! laptop is linked, what SafeAgents' supervisor last said, the `ANTHROPIC_BASE_URL` the shell had at login, and the
//! one in Claude Code's user settings. `apply` makes the settings file match it, `status` shows it, and the supervisor
//! applies it each time SafeAgents' health changes, and again while it runs.

use std::fmt;
use std::path::{Path, PathBuf};

use crate::claude_settings;
use crate::device_file::LinkedDevice;
use crate::paths::Paths;
use crate::safeagents::{self, Health};

/// What a base URL that isn't a URL is kept and shown as, in place of the value, which may hold a credential.
pub const NOT_A_URL: &str = "set (not a URL)";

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
            Reason::InShell { origin } => write!(
                f,
                "ANTHROPIC_BASE_URL is set in your shell ({origin}), so Guard Local stays out of the way"
            ),
            Reason::InSettings { file, origin } => write!(
                f,
                "ANTHROPIC_BASE_URL is set in {} ({origin}), so Guard Local stays out of the way",
                file.display()
            ),
            Reason::CantChange { file, why } => {
                write!(f, "{} can't be changed: {why}", file.display())
            }
        }
    }
}

/// The decision, from its four inputs: whether the laptop is linked; the supervisor's `health`; the shell's base URL
/// as `login` kept it (an origin, or `NOT_A_URL`); and the base URL in user settings (`settings_file`), or why that
/// file can't be read. Through SafeAgents only when linked, running, with no shell base URL, and user settings with
/// none or Guard Local's own; otherwise the first reason that holds, in `Reason`'s order.
pub fn decide(
    linked: bool,
    health: &Health,
    shell_base_url: Option<&str>,
    settings_file: &Path,
    settings_base_url: Result<Option<&str>, &str>,
) -> Decision {
    let ours = safeagents::base_url();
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
            Ok(Some(url)) if url == ours => return Decision::Through,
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

/// The decision for this laptop now, with SafeAgents' `health`: reads `device.json` (one that can't be read is a
/// laptop that isn't linked: `status` says why on its `linked:` line) and user settings.
pub fn decide_now(paths: &Paths, health: &Health) -> Decision {
    let device = LinkedDevice::load(paths).ok().flatten();
    let settings = claude_settings::base_url(paths);
    decide(
        device.is_some(),
        health,
        device
            .as_ref()
            .and_then(|device| device.shell_base_url.as_deref()),
        &paths.claude_settings(),
        settings
            .as_ref()
            .map(Option::as_deref)
            .map_err(String::as_str),
    )
}

/// What `status` adds when SafeAgents isn't running: Claude Code reads its settings' `env` at a session's start, and
/// taking the value out doesn't unset it in a session already running (docs/research/guard-local.md §3).
pub const OPEN_SESSIONS: &str =
    "Claude Code sessions started while it was in the path keep calling it until they're restarted";

/// `status`'s `model calls:` line: the decision the supervisor applies, from the health it last wrote while the
/// service runs (none yet is `Starting`); a service that isn't running has no SafeAgents.
pub fn status_line(paths: &Paths, service_running: bool) -> String {
    let health = if service_running {
        safeagents::read_health(&safeagents::Layout::new(paths)).unwrap_or(Health::Starting)
    } else {
        Health::NotRunning {
            reason: "the service isn't running".to_owned(),
        }
    };
    match decide_now(paths, &health) {
        decision @ Decision::NotThrough(Reason::NotRunning) => {
            format!("{decision}; {OPEN_SESSIONS}")
        }
        decision => decision.to_string(),
    }
}

/// What `apply` decided, and what it did to the settings file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Applied {
    pub decision: Decision,
    /// `Some(true)`: it added Guard Local's base URL; `Some(false)`: it took it out; `None`: it left the file as it was.
    pub changed: Option<bool>,
}

/// Decides (`decide_now`), then writes Guard Local's base URL into user settings, or takes it out, to match. Only its
/// own value is ever taken out. A file it can't change makes the decision `CantChange`, saying why.
pub fn apply(paths: &Paths, health: &Health) -> Applied {
    let decision = decide_now(paths, health);
    let file = paths.claude_settings();
    let cant_change = |why| {
        Decision::NotThrough(Reason::CantChange {
            file: file.clone(),
            why,
        })
    };
    match decision {
        Decision::Through => match claude_settings::add_base_url(paths) {
            Ok(added) => Applied {
                decision,
                changed: added.then_some(true),
            },
            Err(why) => Applied {
                decision: cant_change(why),
                changed: None,
            },
        },
        Decision::NotThrough(_) => match claude_settings::remove_base_url(paths) {
            Ok(removed) => Applied {
                decision,
                changed: removed.then_some(false),
            },
            Err(_) if matches!(decision, Decision::NotThrough(Reason::CantChange { .. })) => {
                Applied {
                    decision,
                    changed: None,
                }
            }
            Err(why) => Applied {
                decision: cant_change(why),
                changed: None,
            },
        },
    }
}

/// `apply` for the supervisor, which runs it each time SafeAgents' health changes and while it runs: it says each
/// change, and each new decision, once, not on every re-check.
pub struct Applier {
    paths: Paths,
    said: Option<Decision>,
}

impl Applier {
    pub fn new(paths: &Paths) -> Applier {
        Applier {
            paths: paths.clone(),
            said: None,
        }
    }

    /// Applies the decision for `health`, and gives back the line for the log when there's something new to say.
    pub fn apply(&mut self, health: &Health) -> Option<String> {
        let Applied { decision, changed } = apply(&self.paths, health);
        let file = self.paths.claude_settings();
        let line = match changed {
            Some(true) => format!(
                "Claude Code's model calls: {decision}; added ANTHROPIC_BASE_URL to {}",
                file.display()
            ),
            Some(false) => format!(
                "Claude Code's model calls: {decision}; took Guard Local's ANTHROPIC_BASE_URL out of {}",
                file.display()
            ),
            None if self.said.as_ref() == Some(&decision) => return None,
            None => format!("Claude Code's model calls: {decision}"),
        };
        self.said = Some(decision);
        Some(line)
    }
}

/// The shell's `ANTHROPIC_BASE_URL` as `login` keeps it: its origin (`origin`), or `None` for no value, an empty one,
/// or Guard Local's own (which a login run from inside a Claude Code session in the path inherits).
pub fn shell_base_url(value: Option<&str>) -> Option<String> {
    let value = value.filter(|value| !value.is_empty())?;
    (value != safeagents::base_url()).then(|| origin(value))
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
            (
                true,
                Health::Running,
                None,
                Ok(Some("http://127.0.0.1:8899/")),
                in_settings(OURS),
            ),
            (
                true,
                Health::Running,
                None,
                Ok(Some("")),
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
        assert_eq!(shell_base_url(None), None);
        assert_eq!(shell_base_url(Some("")), None);
        assert_eq!(shell_base_url(Some(OURS)), None);
        assert_eq!(
            shell_base_url(Some("http://u:p@127.0.0.1:8787/x")).as_deref(),
            Some("http://127.0.0.1:8787")
        );
        assert_eq!(shell_base_url(Some("junk")).as_deref(), Some(NOT_A_URL));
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
            claude_settings::base_url(&self.paths).unwrap()
        }
    }

    #[test]
    fn apply_adds_guard_locals_base_url_while_running_and_takes_it_out_when_not() {
        let laptop = laptop(true, None, Some("{\"model\": \"opus\"}"));

        let applied = apply(&laptop.paths, &Health::Running);
        assert_eq!(
            applied,
            Applied {
                decision: Decision::Through,
                changed: Some(true)
            }
        );
        assert_eq!(laptop.base_url().as_deref(), Some(OURS));
        assert_eq!(apply(&laptop.paths, &Health::Running).changed, None);

        let applied = apply(&laptop.paths, &not_running());
        assert_eq!(
            applied,
            Applied {
                decision: not_through(Reason::NotRunning),
                changed: Some(false)
            }
        );
        assert_eq!(laptop.base_url(), None);
        assert!(laptop.settings().contains("opus"));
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
            assert_eq!(applied.changed, Some(false));
            assert_eq!(laptop.base_url(), None);
        }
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
        assert_eq!(applied.changed, None);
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
            applier.apply(&Health::Starting).as_deref(),
            Some("Claude Code's model calls: not through SafeAgents: SafeAgents isn't running")
        );
        assert_eq!(applier.apply(&Health::Starting), None);
        assert_eq!(
            applier.apply(&Health::Running),
            Some(format!(
                "Claude Code's model calls: through SafeAgents ({OURS}); added ANTHROPIC_BASE_URL to {file}"
            ))
        );
        assert_eq!(applier.apply(&Health::Running), None, "a re-check");
        assert_eq!(
            applier.apply(&not_running()),
            Some(format!(
                "Claude Code's model calls: not through SafeAgents: SafeAgents isn't running; took Guard Local's \
                 ANTHROPIC_BASE_URL out of {file}"
            ))
        );
        assert_eq!(applier.apply(&not_running()), None);
    }
}
