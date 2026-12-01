//! Container-only tests: the real binary against a real systemd user manager. Each is `#[ignore]`d and starts by
//! panicking outside Guard Local's test container, so a plain `cargo test` (or `--ignored`) on a laptop never reaches
//! its user services. `guard-local/scripts/container-test.sh` runs them, through the in-container script, as the
//! test user (and `as_root_…` as root), one at a time: they share the one user service.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use guard_local::lock::{ANOTHER_RUN, TEST_HOLD_VAR};
use guard_local::paths::{Paths, ROOT_VAR, SYSTEMD_UNIT as UNIT};
use guard_local::service::NOT_SET_UP_EXIT;

/// The sandbox root the image lays out like a home, whose `.config` is the test user's manager's XDG_CONFIG_HOME.
const ROOT: &str = "/var/tmp/guard-local-root";

fn paths() -> Paths {
    Paths::at(PathBuf::from(ROOT)).unwrap()
}

fn require_container() {
    let inside = Path::new("/run/.containerenv").exists()
        && Path::new("/etc/guard-local-test-container").exists()
        && std::fs::read_to_string("/proc/1/comm").is_ok_and(|comm| comm.trim() == "systemd");
    assert!(
        inside,
        "container-only test: it runs only inside Guard Local's test container, with systemd as PID 1. \
         Run guard-local/scripts/container-test.sh instead."
    );
}

/// The binary under test: `GUARD_LOCAL_BIN` in the container (the musl build, mounted read-only), else cargo's.
fn binary() -> PathBuf {
    std::env::var_os("GUARD_LOCAL_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_BIN_EXE_guard-local")))
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn guard_local_in(root: &Path, args: &[&str]) -> Output {
    Command::new(binary())
        .args(args)
        .env(ROOT_VAR, root)
        .output()
        .expect("guard-local runs")
}

fn guard_local(args: &[&str]) -> Output {
    guard_local_in(Path::new(ROOT), args)
}

fn succeeds(args: &[&str]) -> String {
    let out = guard_local(args);
    assert!(
        out.status.success(),
        "{args:?} failed ({}): {}{}",
        out.status,
        text(&out.stdout),
        text(&out.stderr)
    );
    text(&out.stdout)
}

fn install(url: &str) {
    succeeds(&["service", "install", "--warden-url", url]);
}

fn systemctl(args: &[&str]) -> Output {
    Command::new("systemctl")
        .arg("--user")
        .args(args)
        .output()
        .expect("systemctl runs")
}

/// `systemctl --user show -p <properties> guard-local.service`, as a map.
fn show(properties: &str) -> BTreeMap<String, String> {
    let out = systemctl(&["show", &format!("--property={properties}"), UNIT]);
    assert!(out.status.success(), "show failed: {}", text(&out.stderr));
    text(&out.stdout)
        .lines()
        .filter_map(|line| line.split_once('='))
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .collect()
}

fn property(name: &str) -> String {
    show(name).remove(name).unwrap_or_default()
}

fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting until {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The service's main process, once it's active and has its SIGTERM handler in place.
fn running_pid() -> i32 {
    let mut pid = 0;
    wait_until("the service is active with its SIGTERM handler", || {
        let state = show("ActiveState,MainPID");
        pid = state["MainPID"].parse().unwrap_or(0);
        state["ActiveState"] == "active" && pid > 0 && catches_sigterm(pid)
    });
    pid
}

/// `SigCgt` in /proc/<pid>/status: a hex mask with bit n-1 set for each signal n the process handles.
fn catches_sigterm(pid: i32) -> bool {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap_or_default();
    status
        .lines()
        .find_map(|line| line.strip_prefix("SigCgt:"))
        .and_then(|mask| u64::from_str_radix(mask.trim(), 16).ok())
        .is_some_and(|mask| mask & (1 << (libc::SIGTERM - 1)) != 0)
}

fn send(pid: i32, signal: libc::c_int) {
    // SAFETY: kill sends a signal to the service's process, which the test user owns; no memory effects.
    assert_eq!(unsafe { libc::kill(pid, signal) }, 0, "kill {pid} failed");
}

/// Starts each test from nothing installed.
fn reset() {
    require_container();
    succeeds(&["service", "uninstall"]);
}

/// Every path under `dir`, with what it is: a folder, a file's contents, or a link's target.
fn listing(dir: &Path) -> BTreeMap<PathBuf, String> {
    fn walk(base: &Path, dir: &Path, found: &mut BTreeMap<PathBuf, String>) {
        let mut entries: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        entries.sort();
        for path in entries {
            let meta = std::fs::symlink_metadata(&path).unwrap();
            let relative = path.strip_prefix(base).unwrap().to_path_buf();
            if meta.is_symlink() {
                let target = std::fs::read_link(&path).unwrap();
                found.insert(relative, format!("link to {}", target.display()));
            } else if meta.is_dir() {
                found.insert(relative, "folder".to_owned());
                walk(base, &path, found);
            } else {
                let contents = std::fs::read(&path).unwrap();
                found.insert(relative, format!("file: {}", text(&contents)));
            }
        }
    }
    let mut found = BTreeMap::new();
    walk(dir, dir, &mut found);
    found
}

fn real_home() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").expect("the test user has a HOME"))
}

#[test]
#[ignore = "container-only: guard-local/scripts/container-test.sh"]
fn install_starts_the_service_enabled_and_status_says_running() {
    reset();
    install("http://warden.test");

    running_pid();
    let status = guard_local(&["status"]);
    let stdout = text(&status.stdout);
    assert_eq!(status.status.code(), Some(0), "{stdout}");
    assert!(stdout.contains("warden: http://warden.test\n"), "{stdout}");
    assert!(stdout.contains("service: running\n"), "{stdout}");

    let enabled = systemctl(&["is-enabled", UNIT]);
    assert_eq!(text(&enabled.stdout).trim(), "enabled");
    reset();
}

#[test]
#[ignore = "container-only: guard-local/scripts/container-test.sh"]
fn sigkill_brings_the_service_back_and_sigterm_stops_it_with_exit_0() {
    reset();
    install("http://warden.test");

    let first = running_pid();
    assert_eq!(property("NRestarts"), "0");
    send(first, libc::SIGKILL);
    wait_until("systemd restarts the killed service", || {
        property("NRestarts") == "1"
    });
    let second = running_pid();
    assert_ne!(first, second, "the service wasn't restarted");

    send(second, libc::SIGTERM);
    wait_until("the service stops on SIGTERM", || {
        property("ActiveState") == "inactive"
    });
    let after = show("NRestarts,ExecMainStatus,Result");
    assert_eq!(after["ExecMainStatus"], "0", "{after:?}");
    assert_eq!(after["Result"], "success", "{after:?}");
    assert_eq!(after["NRestarts"], "1", "SIGTERM restarted it: {after:?}");

    let status = guard_local(&["status"]);
    assert_eq!(status.status.code(), Some(1));
    assert!(text(&status.stdout).contains("service: stopped\n"));
    reset();
}

#[test]
#[ignore = "container-only: guard-local/scripts/container-test.sh"]
fn a_second_install_with_another_url_leaves_one_running_unit_with_the_new_url() {
    reset();
    install("http://warden.test");
    let first = running_pid();
    install("https://other-warden.test");
    let second = running_pid();
    assert_ne!(first, second, "the second install didn't restart it");

    let unit_dir = paths().systemd_unit().parent().unwrap().to_path_buf();
    let units: Vec<_> = std::fs::read_dir(unit_dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("guard-local"))
        .collect();
    assert_eq!(units, [UNIT]);

    let status = guard_local(&["status"]);
    let stdout = text(&status.stdout);
    assert_eq!(status.status.code(), Some(0), "{stdout}");
    assert!(
        stdout.contains("warden: https://other-warden.test\n"),
        "{stdout}"
    );
    assert!(stdout.contains("service: running\n"), "{stdout}");
    reset();
}

#[test]
#[ignore = "container-only: guard-local/scripts/container-test.sh"]
fn two_installs_started_together_never_both_say_they_run_for_different_urls() {
    // Before #684 both said "running for <its URL>" five times out of five; once from nothing, then over an install.
    // Whichever takes the lock holds it a while longer (a debug build's test hold), so the two surely overlap:
    // two installs that didn't would both rightly succeed.
    reset();
    for attempt in 0..5 {
        let urls = ["http://warden-a.test", "http://warden-b.test"];
        let children: Vec<_> = urls
            .iter()
            .map(|url| {
                Command::new(binary())
                    .args(["service", "install", "--warden-url", url])
                    .env(ROOT_VAR, ROOT)
                    .env(TEST_HOLD_VAR, "1500")
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .expect("guard-local runs")
            })
            .collect();
        let outs: Vec<Output> = children
            .into_iter()
            .map(|child| child.wait_with_output().unwrap())
            .collect();
        let said = |out: &Output| format!("{}{}", text(&out.stdout), text(&out.stderr));
        let winners: Vec<usize> = (0..2).filter(|&i| outs[i].status.success()).collect();
        assert_eq!(
            winners.len(),
            1,
            "attempt {attempt}: {:?} / {:?}",
            said(&outs[0]),
            said(&outs[1])
        );
        let (winner, loser) = (winners[0], 1 - winners[0]);
        let stdout = text(&outs[winner].stdout);
        assert!(stdout.contains(urls[winner]), "attempt {attempt}: {stdout}");
        let stderr = text(&outs[loser].stderr);
        assert!(stderr.contains(ANOTHER_RUN), "attempt {attempt}: {stderr}");

        running_pid();
        let status = text(&guard_local(&["status"]).stdout);
        assert!(
            status.contains(&format!("warden: {}\n", urls[winner])),
            "attempt {attempt}: {status}"
        );
        if attempt == 0 {
            continue; // the next attempt installs over this one
        }
        reset();
    }
}

#[test]
#[ignore = "container-only: guard-local/scripts/container-test.sh"]
fn run_with_a_config_without_a_warden_url_is_not_restarted_and_not_failed() {
    reset();
    install("http://warden.test");
    running_pid();
    std::fs::write(paths().config_file(), "{}").unwrap();
    let restart = systemctl(&["restart", UNIT]);
    assert!(restart.status.success(), "{}", text(&restart.stderr));

    wait_until("run stops on the invalid config", || {
        matches!(property("ActiveState").as_str(), "inactive" | "failed")
    });
    let after = show("NRestarts,ActiveState,ExecMainStatus");
    assert_eq!(
        after["ExecMainStatus"],
        NOT_SET_UP_EXIT.to_string(),
        "{after:?}"
    );
    assert_eq!(after["NRestarts"], "0", "systemd restarted it: {after:?}");
    assert_ne!(after["ActiveState"], "failed", "{after:?}");
    reset();
}

#[test]
#[ignore = "container-only: guard-local/scripts/container-test.sh"]
fn uninstall_stops_and_disables_the_service_and_twice_says_nothing_to_remove() {
    // Which files go is the unit tests'; this checks what systemd makes of it.
    reset();
    install("http://warden.test");
    running_pid();

    succeeds(&["service", "uninstall"]);
    assert_eq!(property("ActiveState"), "inactive");
    assert!(!paths().systemd_unit().exists());
    let enabled = systemctl(&["is-enabled", UNIT]);
    assert_ne!(text(&enabled.stdout).trim(), "enabled");

    let status = guard_local(&["status"]);
    let stdout = text(&status.stdout);
    assert_eq!(status.status.code(), Some(1), "{stdout}");
    assert!(stdout.contains("service: not installed\n"), "{stdout}");

    let again = succeeds(&["service", "uninstall"]);
    assert!(again.contains("nothing to remove"), "{again}");
}

#[test]
#[ignore = "container-only: guard-local/scripts/container-test.sh"]
fn install_then_uninstall_leave_the_root_and_the_real_home_as_found() {
    reset();
    let (root, home) = (Path::new(ROOT), real_home());
    assert_ne!(root, home);
    let (root_before, home_before) = (listing(root), listing(&home));

    install("http://warden.test");
    running_pid();
    assert_eq!(
        listing(&home),
        home_before,
        "install wrote under the real home"
    );
    succeeds(&["service", "uninstall"]);

    assert_eq!(listing(root), root_before);
    assert_eq!(listing(&home), home_before);
}

#[test]
#[ignore = "container-only: guard-local/scripts/container-test.sh"]
fn install_under_a_root_the_manager_does_not_read_units_from_is_refused_before_writing() {
    // The test user's manager reads units from ROOT's `.config` (its XDG_CONFIG_HOME), not from this root's.
    reset();
    let elsewhere = tempfile::Builder::new().tempdir_in("/var/tmp").unwrap();

    let out = guard_local_in(
        elsewhere.path(),
        &["service", "install", "--warden-url", "http://warden.test"],
    );
    let stderr = text(&out.stderr);
    assert_eq!(out.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("doesn't read units from"), "{stderr}");
    assert!(
        std::fs::read_dir(elsewhere.path())
            .unwrap()
            .next()
            .is_none(),
        "it wrote into the root"
    );
}

#[test]
#[ignore = "container-only, as root: guard-local/scripts/container-test.sh"]
fn as_root_install_is_refused_before_writing_anything() {
    require_container();
    // SAFETY: geteuid has no preconditions.
    assert_eq!(unsafe { libc::geteuid() }, 0, "run this one as root");
    let root = tempfile::tempdir().unwrap();

    let out = guard_local_in(
        root.path(),
        &["service", "install", "--warden-url", "http://warden.test"],
    );
    assert!(!out.status.success());
    let stderr = text(&out.stderr);
    assert!(stderr.contains("root"), "{stderr}");
    assert!(
        std::fs::read_dir(root.path()).unwrap().next().is_none(),
        "it wrote into the root"
    );
}
