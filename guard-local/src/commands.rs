//! `service install`, `service uninstall` and `status`, against a `ServiceManager`, so the fake can stand in.

use std::fmt;
use std::io::Write;
use std::path::Path;

use crate::config::{self, Config};
use crate::origin::parse_origin;
use crate::paths::Paths;
use crate::service::{ServiceManager, ServiceState};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// What `status` prints when there's no config.
pub const NOT_SET_UP: &str = "not set up: run the install command from Warden";

/// A command that stopped: the message for stderr, and the exit code.
#[derive(Debug, PartialEq, Eq)]
pub struct Failure {
    pub code: i32,
    pub message: String,
}

impl Failure {
    fn new(message: impl Into<String>) -> Failure {
        Failure {
            code: 1,
            message: message.into(),
        }
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

fn io_failure(what: &str, path: &Path, error: std::io::Error) -> Failure {
    Failure::new(format!("couldn't {what} {}: {error}", path.display()))
}

/// Checks every precondition before it writes anything: not root, an `http(s)` origin, a manager that answers.
/// Then it writes the config and the unit and (re)starts the service; run again, it replaces both.
pub fn install(
    paths: &Paths,
    manager: &dyn ServiceManager,
    warden_url: &str,
    exe: &Path,
    as_root: bool,
    out: &mut dyn Write,
) -> Result<(), Failure> {
    if as_root {
        return Err(Failure::new(
            "guard-local service install runs as your own user, not as root: run it again without sudo. \
             (The managed install for every user on this machine comes in a later release.)",
        ));
    }
    let warden_url = parse_origin(warden_url).map_err(|error| Failure::new(error.to_string()))?;
    manager.probe().map_err(Failure::new)?;

    let config = Config { warden_url };
    config::save(paths, &config)
        .map_err(|error| io_failure("write", &paths.config_file(), error))?;
    let state_dir = paths.state_dir();
    std::fs::create_dir_all(&state_dir).map_err(|error| io_failure("make", &state_dir, error))?;
    let unit = manager.unit_path(paths);
    if let Some(parent) = unit.parent() {
        std::fs::create_dir_all(parent).map_err(|error| io_failure("make", parent, error))?;
    }
    std::fs::write(&unit, manager.unit_text(exe, paths))
        .map_err(|error| io_failure("write", &unit, error))?;
    manager.activate(paths).map_err(Failure::new)?;

    // A broken pipe on stdout doesn't undo an install that worked.
    let _ = writeln!(
        out,
        "Guard Local is running as your user service, for Warden at {}. `guard-local status` shows it.",
        config.warden_url
    );
    Ok(())
}

/// Stops and disables the service, then removes the unit, the config and the state. The binary stays.
pub fn uninstall(
    paths: &Paths,
    manager: &dyn ServiceManager,
    out: &mut dyn Write,
) -> Result<(), Failure> {
    let unit = manager.unit_path(paths);
    let leftovers = [unit.clone(), paths.config_dir(), paths.state_dir()];
    let state = manager.state(paths).map_err(Failure::new)?;
    if state == ServiceState::NotInstalled && !leftovers.iter().any(|path| path.exists()) {
        let _ = writeln!(out, "Guard Local isn't installed here: nothing to remove.");
        return Ok(());
    }

    manager.deactivate(paths).map_err(Failure::new)?;
    remove_file(&unit)?;
    manager.forget(paths).map_err(Failure::new)?;
    remove_dir(&paths.config_dir())?;
    remove_dir(&paths.state_dir())?;

    let _ = writeln!(
        out,
        "Removed Guard Local's user service, its config and its state. The binary stays; the install script's \
         uninstall removes it."
    );
    Ok(())
}

fn remove_file(path: &Path) -> Result<(), Failure> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(io_failure("remove", path, error))
        }
        _ => Ok(()),
    }
}

fn remove_dir(path: &Path) -> Result<(), Failure> {
    match std::fs::remove_dir_all(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(io_failure("remove", path, error))
        }
        _ => Ok(()),
    }
}

/// Prints the version, the Warden URL, the service's state and whether it's linked; `true` when it's running.
pub fn status(
    paths: &Paths,
    manager: &dyn ServiceManager,
    out: &mut dyn Write,
) -> Result<bool, Failure> {
    let config = config::load(paths).map_err(|error| Failure::new(error.to_string()))?;
    let state = manager.state(paths).map_err(Failure::new)?;
    let warden = config.map_or_else(|| NOT_SET_UP.to_owned(), |config| config.warden_url);
    // Linking the Device comes with `guard-local login` (spec #562, slice 5).
    let _ = write!(
        out,
        "guard-local {VERSION}\nwarden: {warden}\nservice: {state}\nlinked: no\n"
    );
    Ok(state == ServiceState::Running)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service::fake::FakeManager;

    const EXE: &str = "/opt/guard-local/guard-local";

    struct Sandbox {
        _dir: tempfile::TempDir,
        paths: Paths,
    }

    fn sandbox() -> Sandbox {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        Sandbox { _dir: dir, paths }
    }

    fn entries(paths: &Paths) -> Vec<String> {
        let mut found = Vec::new();
        let mut stack = vec![paths.root().to_path_buf()];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap() {
                let path = entry.unwrap().path();
                found.push(
                    path.strip_prefix(paths.root())
                        .unwrap()
                        .display()
                        .to_string(),
                );
                if path.is_dir() {
                    stack.push(path);
                }
            }
        }
        found.sort();
        found
    }

    fn install_with(
        sandbox: &Sandbox,
        manager: &FakeManager,
        url: &str,
        as_root: bool,
    ) -> (Result<(), Failure>, String) {
        let mut out = Vec::new();
        let result = install(
            &sandbox.paths,
            manager,
            url,
            Path::new(EXE),
            as_root,
            &mut out,
        );
        (result, String::from_utf8(out).unwrap())
    }

    fn status_of(sandbox: &Sandbox, manager: &FakeManager) -> (bool, String) {
        let mut out = Vec::new();
        let running = status(&sandbox.paths, manager, &mut out).unwrap();
        (running, String::from_utf8(out).unwrap())
    }

    #[test]
    fn install_writes_the_config_and_the_unit_then_starts_the_service() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let (result, out) = install_with(&sandbox, &manager, "http://warden.test", false);
        assert_eq!(result, Ok(()));
        assert_eq!(manager.calls(), ["probe", "activate"]);
        assert_eq!(
            config::load(&sandbox.paths).unwrap(),
            Some(Config {
                warden_url: "http://warden.test".into()
            })
        );
        let unit = std::fs::read_to_string(sandbox.paths.systemd_unit()).unwrap();
        assert_eq!(unit, format!("fake unit running {EXE} run\n"));
        assert!(sandbox.paths.state_dir().is_dir());
        assert!(out.contains("http://warden.test"), "{out}");
    }

    #[test]
    fn install_run_again_replaces_the_config_and_restarts() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "http://warden.test", false)
            .0
            .unwrap();
        install_with(&sandbox, &manager, "https://other.test", false)
            .0
            .unwrap();
        assert_eq!(manager.calls(), ["probe", "activate", "probe", "activate"]);
        let (running, out) = status_of(&sandbox, &manager);
        assert!(running);
        assert!(out.contains("https://other.test"), "{out}");
        assert!(!out.contains("http://warden.test"), "{out}");
    }

    #[test]
    fn install_refuses_a_url_that_is_not_an_http_origin_and_writes_nothing() {
        for url in ["ftp://x", "https://x/path", ""] {
            let sandbox = sandbox();
            let manager = FakeManager::new();
            let (result, _) = install_with(&sandbox, &manager, url, false);
            let failure = result.unwrap_err();
            assert!(failure.message.contains("--warden-url"), "{url}: {failure}");
            assert_ne!(failure.code, 0);
            assert_eq!(entries(&sandbox.paths), Vec::<String>::new(), "{url}");
            assert!(!manager.calls().contains(&"activate"), "{url}");
        }
    }

    #[test]
    fn each_bad_url_gets_its_own_message() {
        let messages: Vec<String> = ["ftp://x", "https://x/path", ""]
            .iter()
            .map(|url| {
                install_with(&sandbox(), &FakeManager::new(), url, false)
                    .0
                    .unwrap_err()
                    .message
            })
            .collect();
        assert_ne!(messages[0], messages[1]);
        assert_ne!(messages[1], messages[2]);
        assert_ne!(messages[0], messages[2]);
    }

    #[test]
    fn install_refuses_when_the_service_manager_does_not_answer_and_writes_nothing() {
        let sandbox = sandbox();
        let manager =
            FakeManager::not_answering("the systemd user manager doesn't answer (no bus)");
        let (result, _) = install_with(&sandbox, &manager, "http://warden.test", false);
        let failure = result.unwrap_err();
        assert!(failure.message.contains("doesn't answer"), "{failure}");
        assert_eq!(entries(&sandbox.paths), Vec::<String>::new());
        assert_eq!(manager.calls(), ["probe"]);
    }

    #[test]
    fn install_refuses_root_before_anything_else_and_writes_nothing() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let (result, _) = install_with(&sandbox, &manager, "http://warden.test", true);
        let failure = result.unwrap_err();
        assert!(failure.message.contains("root"), "{failure}");
        assert_eq!(entries(&sandbox.paths), Vec::<String>::new());
        assert_eq!(manager.calls(), Vec::<&str>::new());
    }

    #[test]
    fn status_with_no_config_says_not_set_up_not_installed_and_not_linked() {
        let sandbox = sandbox();
        let (running, out) = status_of(&sandbox, &FakeManager::new());
        assert!(!running);
        assert_eq!(
            out,
            format!(
                "guard-local {VERSION}\nwarden: {NOT_SET_UP}\nservice: not installed\nlinked: no\n"
            )
        );
        assert_eq!(entries(&sandbox.paths), Vec::<String>::new());
    }

    #[test]
    fn status_when_running_prints_the_url_and_is_true() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "http://warden.test", false)
            .0
            .unwrap();
        let (running, out) = status_of(&sandbox, &manager);
        assert!(running);
        assert_eq!(
            out,
            format!(
                "guard-local {VERSION}\nwarden: http://warden.test\nservice: running\nlinked: no\n"
            )
        );
    }

    #[test]
    fn status_when_stopped_is_false() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "http://warden.test", false)
            .0
            .unwrap();
        manager.state.set(ServiceState::Stopped);
        let (running, out) = status_of(&sandbox, &manager);
        assert!(!running);
        assert!(out.contains("\nservice: stopped\n"), "{out}");
    }

    #[test]
    fn uninstall_removes_the_unit_the_config_and_the_state() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "http://warden.test", false)
            .0
            .unwrap();
        let mut out = Vec::new();
        uninstall(&sandbox.paths, &manager, &mut out).unwrap();
        assert_eq!(manager.calls()[2..], ["deactivate", "forget"]);
        assert!(!sandbox.paths.systemd_unit().exists());
        assert!(!sandbox.paths.config_dir().exists());
        assert!(!sandbox.paths.state_dir().exists());
        let (running, status) = status_of(&sandbox, &manager);
        assert!(!running);
        assert!(status.contains("\nservice: not installed\n"), "{status}");
    }

    #[test]
    fn uninstall_with_nothing_installed_says_so_and_succeeds() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let mut out = Vec::new();
        uninstall(&sandbox.paths, &manager, &mut out).unwrap();
        let out = String::from_utf8(out).unwrap();
        assert!(out.contains("nothing to remove"), "{out}");
        assert!(!manager.calls().contains(&"deactivate"));
        assert_eq!(entries(&sandbox.paths), Vec::<String>::new());
    }
}
