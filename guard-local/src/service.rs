//! The OS's service manager, behind one interface: systemd's user manager on Linux, launchd on macOS, and a fake
//! for unit tests.

use std::fmt;
use std::path::{Path, PathBuf};

use crate::paths::Paths;

pub mod launchd;
pub mod systemd;

/// How `run` exits when it isn't set up (no config, or an invalid one): EX_CONFIG from `sysexits.h`, which clap
/// never uses (it exits 2 on a usage error). The systemd unit neither restarts it nor counts it a failure.
pub const NOT_SET_UP_EXIT: u8 = 78;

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
    /// `Ok` when the manager answers, and will find the unit where it's written under the root.
    fn probe(&self, paths: &Paths) -> Result<(), String>;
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

    /// Records each call, and the state follows activate and deactivate. With `no_answer` set, every call fails
    /// with it, as a manager that doesn't answer would; with `start_error` set, `activate` fails with it.
    pub struct FakeManager {
        pub no_answer: Option<String>,
        pub start_error: Option<String>,
        pub state: Cell<ServiceState>,
        pub calls: RefCell<Vec<&'static str>>,
        /// Run once, inside the next `activate`: another command started while this one is part way through.
        during_activate: RefCell<Option<Box<dyn FnOnce()>>>,
        /// Run once, inside the next `deactivate`: what the service does while it's being stopped.
        during_deactivate: RefCell<Option<Box<dyn FnOnce()>>>,
    }

    impl Default for FakeManager {
        fn default() -> FakeManager {
            FakeManager::new()
        }
    }

    impl FakeManager {
        pub fn new() -> FakeManager {
            FakeManager {
                no_answer: None,
                start_error: None,
                state: Cell::new(ServiceState::NotInstalled),
                calls: RefCell::new(Vec::new()),
                during_activate: RefCell::new(None),
                during_deactivate: RefCell::new(None),
            }
        }

        /// Runs `other` inside the next `activate`, before it starts the service.
        pub fn during_activate(&self, other: impl FnOnce() + 'static) {
            *self.during_activate.borrow_mut() = Some(Box::new(other));
        }

        /// Runs `service` inside the next `deactivate`, before the service has stopped.
        pub fn during_deactivate(&self, service: impl FnOnce() + 'static) {
            *self.during_deactivate.borrow_mut() = Some(Box::new(service));
        }

        pub fn not_answering(reason: &str) -> FakeManager {
            FakeManager {
                no_answer: Some(reason.to_owned()),
                ..FakeManager::new()
            }
        }

        pub fn failing_to_start(reason: &str) -> FakeManager {
            FakeManager {
                start_error: Some(reason.to_owned()),
                ..FakeManager::new()
            }
        }

        pub fn calls(&self) -> Vec<&'static str> {
            self.calls.borrow().clone()
        }

        /// Records the call; `Err` when the manager doesn't answer.
        fn call(&self, name: &'static str) -> Result<(), String> {
            self.calls.borrow_mut().push(name);
            self.no_answer.clone().map_or(Ok(()), Err)
        }
    }

    impl ServiceManager for FakeManager {
        fn unit_path(&self, paths: &Paths) -> PathBuf {
            paths.systemd_unit()
        }

        fn unit_text(&self, exe: &Path, _paths: &Paths) -> String {
            format!("fake unit running {} run\n", exe.display())
        }

        fn probe(&self, _paths: &Paths) -> Result<(), String> {
            self.call("probe")
        }

        fn activate(&self, _paths: &Paths) -> Result<(), String> {
            self.call("activate")?;
            let other = self.during_activate.borrow_mut().take();
            if let Some(other) = other {
                other();
            }
            if let Some(error) = &self.start_error {
                self.state.set(ServiceState::Stopped);
                return Err(error.clone());
            }
            self.state.set(ServiceState::Running);
            Ok(())
        }

        fn deactivate(&self, _paths: &Paths) -> Result<(), String> {
            self.call("deactivate")?;
            let service = self.during_deactivate.borrow_mut().take();
            if let Some(service) = service {
                service();
            }
            self.state.set(ServiceState::Stopped);
            Ok(())
        }

        fn forget(&self, _paths: &Paths) -> Result<(), String> {
            self.call("forget")?;
            self.state.set(ServiceState::NotInstalled);
            Ok(())
        }

        fn state(&self, _paths: &Paths) -> Result<ServiceState, String> {
            self.no_answer.clone().map_or(Ok(self.state.get()), Err)
        }
    }
}
