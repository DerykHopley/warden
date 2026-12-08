//! systemd's user manager (`systemctl --user`), on Linux.

use std::path::{Path, PathBuf};

use super::{NOT_SET_UP_EXIT, ServiceManager, ServiceState, run_command};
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
         # `run` exits {NOT_SET_UP_EXIT} when it isn't set up: starting it again wouldn't help, and it's a stop, not a failure.\n\
         RestartPreventExitStatus={NOT_SET_UP_EXIT}\n\
         SuccessExitStatus={NOT_SET_UP_EXIT}\n\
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

    fn probe(&self, paths: &Paths) -> Result<(), String> {
        let shown = systemctl(&["show", "--property=UnitPath"]).map_err(not_answering)?;
        let unit_dir = unit_dir(paths);
        if reads_units_from(&shown, &unit_dir) {
            return Ok(());
        }
        Err(format!(
            "the systemd user manager doesn't read units from {}, where Guard Local would write its unit (under \
             {}), so it couldn't start it. Your manager's XDG_CONFIG_HOME (or {ROOT_VAR}) points elsewhere: \
             run it again with {ROOT_VAR} unset and XDG_CONFIG_HOME unset or set to ~/.config.",
            unit_dir.display(),
            paths.root().display()
        ))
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
        let shown = systemctl(&["show", "--property=LoadState,ActiveState", SYSTEMD_UNIT])
            .map_err(not_answering)?;
        Ok(parse_state(&shown))
    }
}

/// What to say when `systemctl --user` fails before it can tell us anything.
fn not_answering(error: String) -> String {
    format!(
        "the systemd user manager doesn't answer ({error}). Guard Local runs as a user service: run this from your \
         own login session (a desktop, or SSH with `loginctl enable-linger $USER`), then run it again."
    )
}

fn unit_dir(paths: &Paths) -> PathBuf {
    let unit = paths.systemd_unit();
    unit.parent().map_or(unit.clone(), Path::to_path_buf)
}

/// Whether `systemctl --user show -p UnitPath`'s folders include `dir`, the same folder by another path counted.
fn reads_units_from(shown: &str, dir: &Path) -> bool {
    let Some(listed) = shown
        .lines()
        .find_map(|line| line.strip_prefix("UnitPath="))
    else {
        return false;
    };
    // The folders are joined by spaces, unescaped: a whole-word match finds one with a space in it.
    if format!(" {listed} ").contains(&format!(" {} ", dir.display())) {
        return true;
    }
    let wanted = resolved(dir);
    listed
        .split_whitespace()
        .any(|folder| resolved(Path::new(folder)) == wanted)
}

/// The path with symlinks resolved as far as it exists; the rest, which install would make, is kept as written.
fn resolved(path: &Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut existing = path;
    loop {
        if let Ok(real) = std::fs::canonicalize(existing) {
            return rest.iter().rev().fold(real, |full, part| full.join(part));
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_owned());
                existing = parent;
            }
            _ => return path.to_path_buf(),
        }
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
    fn the_unit_does_not_restart_run_when_it_is_not_set_up() {
        let text = unit_text(Path::new("/bin/guard-local"), &paths("/home/ada"));
        assert!(text.contains("\nRestartPreventExitStatus=78\n"), "{text}");
        // Not set up is a clean stop, so the unit isn't left `failed` (#684). Not 2: clap exits 2 on a usage
        // error, which is a failure.
        assert!(text.contains("\nSuccessExitStatus=78\n"), "{text}");
    }

    fn unit_path_line(dirs: &[&str]) -> String {
        format!("UnitPath={}\n", dirs.join(" "))
    }

    #[test]
    fn the_manager_reads_a_unit_folder_it_lists() {
        let shown = unit_path_line(&[
            "/home/ada/.config/systemd/user.control",
            "/home/ada/.config/systemd/user",
            "/etc/systemd/user",
        ]);
        assert!(reads_units_from(
            &shown,
            Path::new("/home/ada/.config/systemd/user")
        ));
    }

    #[test]
    fn the_manager_does_not_read_a_unit_folder_it_does_not_list() {
        // XDG_CONFIG_HOME moved the manager's folder away from the root's `.config`.
        let shown = unit_path_line(&[
            "/home/ada/dotfiles/systemd/user.control",
            "/home/ada/dotfiles/systemd/user",
            "/etc/systemd/user",
        ]);
        assert!(!reads_units_from(
            &shown,
            Path::new("/home/ada/.config/systemd/user")
        ));
        assert!(!reads_units_from(
            "",
            Path::new("/home/ada/.config/systemd/user")
        ));
    }

    #[test]
    fn a_unit_folder_with_a_space_is_found() {
        let shown = unit_path_line(&["/home/a b/.config/systemd/user", "/etc/systemd/user"]);
        assert!(reads_units_from(
            &shown,
            Path::new("/home/a b/.config/systemd/user")
        ));
    }

    #[test]
    fn a_unit_folder_reached_through_a_symlink_is_the_same_folder() {
        // Fedora Atomic's /home is a link to /var/home, so HOME and the manager can name one folder two ways.
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("var-home/ada");
        std::fs::create_dir_all(&real).unwrap();
        let link = dir.path().join("home");
        std::os::unix::fs::symlink(dir.path().join("var-home"), &link).unwrap();
        let shown = unit_path_line(&[&real.join(".config/systemd/user").display().to_string()]);
        assert!(reads_units_from(
            &shown,
            &link.join("ada/.config/systemd/user")
        ));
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
