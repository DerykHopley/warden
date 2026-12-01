//! launchd, on macOS: a LaunchAgent in the user's `gui/<uid>` domain. Only its plist's text is tested here; a real
//! macOS run is #666's smoke.

use std::path::{Path, PathBuf};

use super::{ServiceManager, ServiceState, run_command};
use crate::paths::{LAUNCHD_LABEL, Paths, ROOT_VAR};

pub struct Launchd {
    uid: u32,
}

impl Launchd {
    pub fn for_current_user() -> Launchd {
        // SAFETY: getuid has no preconditions and can't fail.
        Launchd {
            uid: unsafe { libc::getuid() },
        }
    }

    fn domain(&self) -> String {
        format!("gui/{}", self.uid)
    }

    fn target(&self) -> String {
        format!("gui/{}/{LAUNCHD_LABEL}", self.uid)
    }
}

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

pub fn plist_text(exe: &Path, paths: &Paths) -> String {
    let exe = xml_escape(&exe.display().to_string());
    let root = xml_escape(&paths.root().display().to_string());
    let log = xml_escape(
        &paths
            .state_dir()
            .join("guard-local.log")
            .display()
            .to_string(),
    );
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Guard Local's LaunchAgent, written by `guard-local service install`; run that again to change it, and
     `guard-local service uninstall` to remove it. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>{ROOT_VAR}</key>
    <string>{root}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>{log}</string>
  <key>StandardErrorPath</key>
  <string>{log}</string>
</dict>
</plist>
"#
    )
}

impl ServiceManager for Launchd {
    fn unit_path(&self, paths: &Paths) -> PathBuf {
        paths.launchd_plist()
    }

    fn unit_text(&self, exe: &Path, paths: &Paths) -> String {
        plist_text(exe, paths)
    }

    fn probe(&self) -> Result<(), String> {
        run_command("launchctl", &["print", &self.domain()]).map(|_| ()).map_err(|error| {
            format!(
                "launchd doesn't answer for your login ({error}). Guard Local runs as a LaunchAgent: run this from \
                 your own logged-in macOS session, then run it again."
            )
        })
    }

    fn activate(&self, paths: &Paths) -> Result<(), String> {
        // A loaded agent is booted out first, so a second install restarts it on its new plist and config.
        let _ = run_command("launchctl", &["bootout", &self.target()]);
        run_command("launchctl", &["enable", &self.target()])?;
        let plist = paths.launchd_plist().display().to_string();
        run_command("launchctl", &["bootstrap", &self.domain(), &plist]).map(|_| ())
    }

    fn deactivate(&self, paths: &Paths) -> Result<(), String> {
        if self.state(paths)? == ServiceState::NotInstalled {
            return Ok(());
        }
        let _ = run_command("launchctl", &["bootout", &self.target()]);
        Ok(())
    }

    fn forget(&self, _paths: &Paths) -> Result<(), String> {
        Ok(())
    }

    fn state(&self, paths: &Paths) -> Result<ServiceState, String> {
        match run_command("launchctl", &["print", &self.target()]) {
            Ok(printed) if printed.lines().any(|line| line.trim() == "state = running") => {
                Ok(ServiceState::Running)
            }
            Ok(_) => Ok(ServiceState::Stopped),
            Err(_) if paths.launchd_plist().exists() => Ok(ServiceState::Stopped),
            Err(_) => Ok(ServiceState::NotInstalled),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_plist_runs_the_binary_at_load_and_keeps_it_alive_on_failure() {
        let paths = Paths::at(PathBuf::from("/Users/ada")).unwrap();
        let text = plist_text(Path::new("/Users/ada/.local/bin/guard-local"), &paths);
        let expected = [
            "<key>Label</key>\n  <string>dev.warden.guard-local</string>",
            "<key>ProgramArguments</key>\n  <array>\n    <string>/Users/ada/.local/bin/guard-local</string>\n    \
             <string>run</string>\n  </array>",
            "<key>GUARD_LOCAL_ROOT</key>\n    <string>/Users/ada</string>",
            "<key>RunAtLoad</key>\n  <true/>",
            "<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>",
            "<string>/Users/ada/.local/state/guard-local/guard-local.log</string>",
        ];
        for part in expected {
            assert!(text.contains(part), "missing {part:?} in\n{text}");
        }
    }

    #[test]
    fn the_plist_escapes_xml_in_paths() {
        let paths = Paths::at(PathBuf::from("/Users/a&b")).unwrap();
        let text = plist_text(Path::new("/opt/<bin>/guard-local"), &paths);
        assert!(
            text.contains("<string>/opt/&lt;bin&gt;/guard-local</string>"),
            "{text}"
        );
        assert!(text.contains("<string>/Users/a&amp;b</string>"), "{text}");
    }

    #[test]
    fn the_plist_lives_in_launch_agents_under_its_label() {
        let paths = Paths::at(PathBuf::from("/Users/ada")).unwrap();
        assert_eq!(
            Launchd { uid: 501 }.unit_path(&paths),
            Path::new("/Users/ada/Library/LaunchAgents/dev.warden.guard-local.plist")
        );
        assert_eq!(
            Launchd { uid: 501 }.target(),
            "gui/501/dev.warden.guard-local"
        );
    }
}
