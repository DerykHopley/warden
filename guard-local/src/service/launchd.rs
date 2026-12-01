//! launchd, on macOS: a LaunchAgent in the user's `gui/<uid>` domain. Only its plist's text is tested here; a real
//! macOS run is #666's smoke.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::{ServiceManager, ServiceState, run_command};
use crate::paths::{LAUNCHD_LABEL, Paths, ROOT_VAR};

/// Set in the plist: `run` started by launchd exits 0 when it isn't set up, as KeepAlive restarts any other exit.
pub const UNDER_LAUNCHD_VAR: &str = "GUARD_LOCAL_UNDER_LAUNCHD";

/// Runs `launchctl` (or, in the unit tests, a script standing in for it).
type Runner = Box<dyn Fn(&str, &[&str]) -> Result<String, String>>;

pub struct Launchd {
    uid: u32,
    run: Runner,
    /// How long a booted-out agent may take to unload before install or uninstall gives up.
    unload_wait: Duration,
    poll: Duration,
}

impl Launchd {
    pub fn for_current_user() -> Launchd {
        Launchd {
            // SAFETY: getuid has no preconditions and can't fail.
            uid: unsafe { libc::getuid() },
            run: Box::new(run_command),
            unload_wait: Duration::from_secs(10),
            poll: Duration::from_millis(100),
        }
    }

    fn launchctl(&self, args: &[&str]) -> Result<String, String> {
        (self.run)("launchctl", args)
    }

    fn loaded(&self) -> bool {
        self.launchctl(&["print", &self.target()]).is_ok()
    }

    /// Boots the agent out, then waits until launchd no longer has it: bootout returns before the agent is gone,
    /// and a bootstrap before then fails with "5: Input/output error". `Ok` when it wasn't loaded.
    fn unload(&self) -> Result<(), String> {
        if !self.loaded() {
            return Ok(());
        }
        let booted_out = self.launchctl(&["bootout", &self.target()]);
        let deadline = Instant::now() + self.unload_wait;
        while self.loaded() {
            if Instant::now() >= deadline {
                let why = booted_out
                    .err()
                    .map_or_else(String::new, |error| format!(" ({error})"));
                return Err(format!(
                    "Guard Local's LaunchAgent is still loaded {} seconds after `launchctl bootout {}`{why}. Run the \
                     command again; if it stays, log out and back in first.",
                    self.unload_wait.as_secs(),
                    self.target()
                ));
            }
            std::thread::sleep(self.poll);
        }
        Ok(())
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
    let log = xml_escape(&paths.log_file().display().to_string());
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
    <key>{UNDER_LAUNCHD_VAR}</key>
    <string>1</string>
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

    fn probe(&self, _paths: &Paths) -> Result<(), String> {
        self.launchctl(&["print", &self.domain()])
            .map(|_| ())
            .map_err(|error| {
                format!(
                    "launchd doesn't answer for your login ({error}). Guard Local runs as a LaunchAgent: run this \
                     from your own logged-in macOS session, then run it again."
                )
            })
    }

    fn activate(&self, paths: &Paths) -> Result<(), String> {
        // A loaded agent is booted out first, so a second install restarts it on its new plist and config.
        self.unload()?;
        self.launchctl(&["enable", &self.target()])?;
        let plist = paths.launchd_plist().display().to_string();
        self.launchctl(&["bootstrap", &self.domain(), &plist])
            .map(|_| ())
    }

    fn deactivate(&self, _paths: &Paths) -> Result<(), String> {
        self.unload()
    }

    fn forget(&self, _paths: &Paths) -> Result<(), String> {
        Ok(())
    }

    fn state(&self, paths: &Paths) -> Result<ServiceState, String> {
        match self.launchctl(&["print", &self.target()]) {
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
    use std::cell::RefCell;
    use std::rc::Rc;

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
            "<key>GUARD_LOCAL_UNDER_LAUNCHD</key>\n    <string>1</string>",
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
        let launchd = Launchd::for_current_user();
        assert_eq!(
            launchd.unit_path(&paths),
            Path::new("/Users/ada/Library/LaunchAgents/dev.warden.guard-local.plist")
        );
        assert_eq!(
            Launchd::scripted(Script::default()).0.target(),
            "gui/501/dev.warden.guard-local"
        );
    }

    /// A pretend `launchctl` for one agent: `bootout` starts unloading it, and `print` still finds it for `lingers`
    /// more calls (launchd unloads asynchronously); `bootstrap` fails with launchd's I/O error while it's loaded.
    #[derive(Default)]
    struct Script {
        loaded: bool,
        unloading: bool,
        lingers: u32,
        bootout_error: Option<&'static str>,
        calls: Vec<String>,
    }

    impl Launchd {
        fn scripted(script: Script) -> (Launchd, Rc<RefCell<Script>>) {
            let script = Rc::new(RefCell::new(script));
            let shared = Rc::clone(&script);
            let run = move |program: &str, args: &[&str]| -> Result<String, String> {
                let mut s = shared.borrow_mut();
                s.calls.push(format!("{program} {}", args.join(" ")));
                let ours = args.get(1).is_some_and(|arg| arg.ends_with(LAUNCHD_LABEL));
                match args[0] {
                    "bootout" => {
                        if let Some(error) = s.bootout_error {
                            return Err(error.to_owned());
                        }
                        if !s.loaded {
                            return Err("Boot-out failed: 3: No such process".to_owned());
                        }
                        s.unloading = true;
                        Ok(String::new())
                    }
                    "print" if ours => {
                        if s.loaded && s.unloading {
                            if s.lingers == 0 {
                                s.loaded = false;
                                s.unloading = false;
                            } else {
                                s.lingers -= 1;
                            }
                        }
                        if s.loaded {
                            Ok("\tstate = running\n".to_owned())
                        } else {
                            Err("Could not find service".to_owned())
                        }
                    }
                    "bootstrap" if s.loaded => {
                        Err("Bootstrap failed: 5: Input/output error".to_owned())
                    }
                    "bootstrap" => {
                        s.loaded = true;
                        Ok(String::new())
                    }
                    _ => Ok(String::new()),
                }
            };
            let launchd = Launchd {
                uid: 501,
                run: Box::new(run),
                unload_wait: Duration::from_millis(200),
                poll: Duration::from_millis(1),
            };
            (launchd, script)
        }
    }

    fn sandbox() -> (tempfile::TempDir, Paths) {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        (dir, paths)
    }

    #[test]
    fn activate_waits_until_the_old_agent_is_gone_before_bootstrapping_again() {
        let (_dir, paths) = sandbox();
        let (launchd, script) = Launchd::scripted(Script {
            loaded: true,
            lingers: 3,
            ..Script::default()
        });
        assert_eq!(launchd.activate(&paths), Ok(()));
        assert!(script.borrow().loaded);
    }

    #[test]
    fn activate_with_nothing_loaded_bootstraps_it() {
        let (_dir, paths) = sandbox();
        let (launchd, script) = Launchd::scripted(Script::default());
        assert_eq!(launchd.activate(&paths), Ok(()));
        assert!(script.borrow().loaded);
    }

    #[test]
    fn activate_stops_when_the_old_agent_does_not_unload() {
        let (_dir, paths) = sandbox();
        let (launchd, script) = Launchd::scripted(Script {
            loaded: true,
            lingers: u32::MAX,
            ..Script::default()
        });
        let error = launchd.activate(&paths).unwrap_err();
        assert!(error.contains("still loaded"), "{error}");
        assert!(
            !script
                .borrow()
                .calls
                .iter()
                .any(|call| call.contains("bootstrap")),
            "it bootstrapped over a loaded agent"
        );
    }

    #[test]
    fn deactivate_waits_until_the_agent_is_gone() {
        let (_dir, paths) = sandbox();
        let (launchd, script) = Launchd::scripted(Script {
            loaded: true,
            lingers: 2,
            ..Script::default()
        });
        assert_eq!(launchd.deactivate(&paths), Ok(()));
        assert!(!script.borrow().loaded);
    }

    #[test]
    fn deactivate_reports_a_bootout_that_leaves_the_agent_loaded() {
        let (_dir, paths) = sandbox();
        let (launchd, _script) = Launchd::scripted(Script {
            loaded: true,
            bootout_error: Some("Boot-out failed: 1: Operation not permitted"),
            ..Script::default()
        });
        let error = launchd.deactivate(&paths).unwrap_err();
        assert!(error.contains("Operation not permitted"), "{error}");
    }

    #[test]
    fn deactivate_with_nothing_loaded_is_ok() {
        let (_dir, paths) = sandbox();
        let (launchd, _script) = Launchd::scripted(Script::default());
        assert_eq!(launchd.deactivate(&paths), Ok(()));
    }
}
