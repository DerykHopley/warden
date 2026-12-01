//! The OS's service manager, behind one interface: systemd's user manager on Linux, launchd on macOS, and a fake
//! for unit tests.

use std::fmt;
use std::path::{Path, PathBuf};

use crate::paths::Paths;

pub mod launchd;
pub mod systemd;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceState {
    Running,
    Stopped,
    NotInstalled,
}

impl fmt::Display for ServiceState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            ServiceState::Running => "running",
            ServiceState::Stopped => "stopped",
            ServiceState::NotInstalled => "not installed",
        })
    }
}

/// Each `Err` is a sentence for the person: what failed, and what to do.
pub trait ServiceManager {
    /// The unit file (or plist) under the root.
    fn unit_path(&self, paths: &Paths) -> PathBuf;
    /// The unit's text: it runs `<exe> run` with `GUARD_LOCAL_ROOT` set to the root.
    fn unit_text(&self, exe: &Path, paths: &Paths) -> String;
    /// `Ok` when the manager answers.
    fn probe(&self) -> Result<(), String>;
    /// After the unit is written: load it, enable it at login, and (re)start it.
    fn activate(&self, paths: &Paths) -> Result<(), String>;
    /// Before the unit is removed: stop it and disable it. `Ok` when it isn't loaded.
    fn deactivate(&self, paths: &Paths) -> Result<(), String>;
    /// After the unit is removed: let the manager forget it.
    fn forget(&self, paths: &Paths) -> Result<(), String>;
    /// What the manager says about the service.
    fn state(&self, paths: &Paths) -> Result<ServiceState, String>;
}

/// The manager for the OS this binary was built for.
pub fn for_this_os() -> Box<dyn ServiceManager> {
    if cfg!(target_os = "macos") {
        Box::new(launchd::Launchd::for_current_user())
    } else {
        Box::new(systemd::SystemdUser)
    }
}

/// Runs a manager's command line; `Err` holds its stderr (or why it didn't start).
pub(crate) fn run_command(program: &str, args: &[&str]) -> Result<String, String> {
    let output = std::process::Command::new(program)
        .args(args)
        .output()
        .map_err(|error| format!("`{program}` didn't start: {error}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(format!(
            "`{program} {}` failed ({}): {}",
            args.join(" "),
            output.status,
            stderr.trim()
        ))
    }
}

#[cfg(test)]
pub mod fake {
    use std::cell::{Cell, RefCell};

    use super::*;

    /// Records each call; `probe` answers with `probe_error`, and the state follows activate and deactivate.
    pub struct FakeManager {
        pub probe_error: Option<String>,
        pub state: Cell<ServiceState>,
        pub calls: RefCell<Vec<&'static str>>,
    }

    impl Default for FakeManager {
        fn default() -> FakeManager {
            FakeManager::new()
        }
    }

    impl FakeManager {
        pub fn new() -> FakeManager {
            FakeManager {
                probe_error: None,
                state: Cell::new(ServiceState::NotInstalled),
                calls: RefCell::new(Vec::new()),
            }
        }

        pub fn not_answering(reason: &str) -> FakeManager {
            FakeManager {
                probe_error: Some(reason.to_owned()),
                ..FakeManager::new()
            }
        }

        pub fn calls(&self) -> Vec<&'static str> {
            self.calls.borrow().clone()
        }
    }

    impl ServiceManager for FakeManager {
        fn unit_path(&self, paths: &Paths) -> PathBuf {
            paths.systemd_unit()
        }

        fn unit_text(&self, exe: &Path, _paths: &Paths) -> String {
            format!("fake unit running {} run\n", exe.display())
        }

        fn probe(&self) -> Result<(), String> {
            self.calls.borrow_mut().push("probe");
            self.probe_error.clone().map_or(Ok(()), Err)
        }

        fn activate(&self, _paths: &Paths) -> Result<(), String> {
            self.calls.borrow_mut().push("activate");
            self.state.set(ServiceState::Running);
            Ok(())
        }

        fn deactivate(&self, _paths: &Paths) -> Result<(), String> {
            self.calls.borrow_mut().push("deactivate");
            self.state.set(ServiceState::Stopped);
            Ok(())
        }

        fn forget(&self, _paths: &Paths) -> Result<(), String> {
            self.calls.borrow_mut().push("forget");
            self.state.set(ServiceState::NotInstalled);
            Ok(())
        }

        fn state(&self, _paths: &Paths) -> Result<ServiceState, String> {
            Ok(self.state.get())
        }
    }
}
