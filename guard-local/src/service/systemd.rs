//! systemd's user manager (`systemctl --user`), on Linux.

use std::path::{Path, PathBuf};

use super::{ServiceManager, ServiceState, run_command};
use crate::paths::{Paths, ROOT_VAR, SYSTEMD_UNIT};

pub struct SystemdUser;

fn systemctl(args: &[&str]) -> Result<String, String> {
    let mut all = vec!["--user"];
    all.extend_from_slice(args);
    run_command("systemctl", &all)
}

/// One word of a unit file, in double quotes: `\` and `"` escaped, `%` doubled (a specifier), and `$` doubled
/// where the line expands variables (`ExecStart=`).
fn quote(word: &str, expands_variables: bool) -> String {
    let mut quoted = String::from("\"");
    for character in word.chars() {
        match character {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            '%' => quoted.push_str("%%"),
            '$' if expands_variables => quoted.push_str("$$"),
            other => quoted.push(other),
        }
    }
    quoted.push('"');
    quoted
}

pub fn unit_text(exe: &Path, paths: &Paths) -> String {
    let root = format!("{ROOT_VAR}={}", paths.root().display());
    format!(
        "# Guard Local's user service, written by `guard-local service install`; run that again to change it,\n\
         # and `guard-local service uninstall` to remove it.\n\
         [Unit]\n\
         Description=Guard Local, Warden's service on this laptop\n\
         \n\
         [Service]\n\
         Type=exec\n\
         Environment={}\n\
         ExecStart={} run\n\
         Restart=on-failure\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n",
        quote(&root, false),
        quote(&exe.display().to_string(), true),
    )
}

impl ServiceManager for SystemdUser {
    fn unit_path(&self, paths: &Paths) -> PathBuf {
        paths.systemd_unit()
    }

    fn unit_text(&self, exe: &Path, paths: &Paths) -> String {
        unit_text(exe, paths)
    }

    fn probe(&self) -> Result<(), String> {
        systemctl(&["show", "--property=Version"]).map(|_| ()).map_err(|error| {
            format!(
                "the systemd user manager doesn't answer ({error}). Guard Local runs as a user service: run this \
                 from your own login session (a desktop, or SSH with `loginctl enable-linger $USER`), then run it again."
            )
        })
    }

    fn activate(&self, _paths: &Paths) -> Result<(), String> {
        systemctl(&["daemon-reload"])?;
        systemctl(&["enable", SYSTEMD_UNIT])?;
        // restart starts a stopped service, and restarts a running one on its new unit and config.
        systemctl(&["restart", SYSTEMD_UNIT])?;
        Ok(())
    }

    fn deactivate(&self, paths: &Paths) -> Result<(), String> {
        if self.state(paths)? == ServiceState::NotInstalled {
            return Ok(());
        }
        systemctl(&["disable", "--now", SYSTEMD_UNIT]).map(|_| ())
    }

    fn forget(&self, _paths: &Paths) -> Result<(), String> {
        systemctl(&["daemon-reload"])?;
        // A unit that failed stays listed until its failure is reset; there may be none, so its error is ignored.
        let _ = systemctl(&["reset-failed", SYSTEMD_UNIT]);
        Ok(())
    }

    fn state(&self, _paths: &Paths) -> Result<ServiceState, String> {
        let shown = systemctl(&["show", "--property=LoadState,ActiveState", SYSTEMD_UNIT])?;
        Ok(parse_state(&shown))
    }
}

/// `systemctl show -p LoadState,ActiveState`'s output, as a state.
fn parse_state(shown: &str) -> ServiceState {
    let value = |key: &str| {
        shown
            .lines()
            .find_map(|line| line.strip_prefix(key)?.strip_prefix('='))
            .unwrap_or("")
    };
    match (value("LoadState"), value("ActiveState")) {
        ("not-found", _) | ("", _) => ServiceState::NotInstalled,
        (_, "active") => ServiceState::Running,
        _ => ServiceState::Stopped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(root: &str) -> Paths {
        Paths::at(PathBuf::from(root)).unwrap()
    }

    #[test]
    fn the_unit_runs_the_binary_with_run_restarts_on_failure_and_starts_at_login() {
        let text = unit_text(
            Path::new("/home/ada/.local/bin/guard-local"),
            &paths("/home/ada"),
        );
        assert!(
            text.contains("\nExecStart=\"/home/ada/.local/bin/guard-local\" run\n"),
            "{text}"
        );
        assert!(
            text.contains("\nEnvironment=\"GUARD_LOCAL_ROOT=/home/ada\"\n"),
            "{text}"
        );
        assert!(text.contains("\nRestart=on-failure\n"), "{text}");
        assert!(
            text.contains("\n[Install]\nWantedBy=default.target\n"),
            "{text}"
        );
    }

    #[test]
    fn quotes_spaces_and_escapes_what_systemd_would_expand() {
        let text = unit_text(
            Path::new("/opt/my \"tools\"/50%/$bin"),
            &paths("/home/a b%"),
        );
        assert!(
            text.contains("ExecStart=\"/opt/my \\\"tools\\\"/50%%/$$bin\" run\n"),
            "{text}"
        );
        assert!(
            text.contains("Environment=\"GUARD_LOCAL_ROOT=/home/a b%%\"\n"),
            "{text}"
        );
    }

    #[test]
    fn reads_the_state_systemd_shows() {
        assert_eq!(
            parse_state("LoadState=loaded\nActiveState=active\n"),
            ServiceState::Running
        );
        assert_eq!(
            parse_state("LoadState=loaded\nActiveState=inactive\n"),
            ServiceState::Stopped
        );
        assert_eq!(
            parse_state("LoadState=loaded\nActiveState=failed\n"),
            ServiceState::Stopped
        );
        assert_eq!(
            parse_state("LoadState=loaded\nActiveState=activating\n"),
            ServiceState::Stopped
        );
        assert_eq!(
            parse_state("LoadState=not-found\nActiveState=inactive\n"),
            ServiceState::NotInstalled
        );
    }
}
