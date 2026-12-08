//! The real binary, run as a child process. Nothing here reaches a service manager: each command that would
//! stops first, on a missing root or a missing config.

use std::io::{BufRead, BufReader, ErrorKind};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Output, Stdio};

use guard_local::config::{self, Config};
use guard_local::origin::parse_origin;
use guard_local::paths::{Paths, ROOT_VAR};
use guard_local::service::NOT_SET_UP_EXIT;
use guard_local::service::launchd::UNDER_LAUNCHD_VAR;

fn guard_local() -> Command {
    Command::new(env!("CARGO_BIN_EXE_guard-local"))
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn run(command: &mut Command) -> Output {
    command.output().expect("guard-local runs")
}

fn is_empty(dir: &Path) -> bool {
    std::fs::read_dir(dir).unwrap().next().is_none()
}

/// A command run with neither `GUARD_LOCAL_ROOT` nor `HOME`, from an empty folder that must stay empty.
fn without_a_root(args: &[&str]) -> Output {
    let cwd = tempfile::tempdir().unwrap();
    let out = run(guard_local()
        .args(args)
        .env_remove(ROOT_VAR)
        .env_remove("HOME")
        .current_dir(cwd.path()));
    assert!(
        is_empty(cwd.path()),
        "{args:?} wrote into its working folder"
    );
    out
}

#[test]
fn version_prints_the_crate_version() {
    let out = run(guard_local().arg("--version"));
    assert!(out.status.success());
    assert_eq!(
        text(&out.stdout),
        concat!("guard-local ", env!("CARGO_PKG_VERSION"), "\n")
    );
}

#[test]
fn with_neither_root_nor_home_each_command_stops_naming_both() {
    let commands: [&[&str]; 3] = [
        &["status"],
        &["run"],
        &["service", "install", "--warden-url", "https://warden.test"],
    ];
    for args in commands {
        let out = without_a_root(args);
        assert!(!out.status.success(), "{args:?} exited 0");
        let stderr = text(&out.stderr);
        assert!(stderr.contains(ROOT_VAR), "{args:?}: {stderr}");
        assert!(stderr.contains("HOME"), "{args:?}: {stderr}");
    }
}

#[test]
fn run_with_no_config_exits_not_set_up_naming_service_install() {
    let root = tempfile::tempdir().unwrap();
    let out = run(guard_local().arg("run").env(ROOT_VAR, root.path()));
    assert_eq!(out.status.code(), Some(NOT_SET_UP_EXIT.into()));
    let stderr = text(&out.stderr);
    assert!(stderr.contains("guard-local service install"), "{stderr}");
    assert!(is_empty(root.path()));
}

/// An invalid config is "not set up" too: starting `run` again wouldn't help, so systemd mustn't restart it.
#[test]
fn run_with_a_config_without_a_warden_url_exits_not_set_up_naming_the_file() {
    let root = tempfile::tempdir().unwrap();
    let paths = Paths::at(root.path().to_path_buf()).unwrap();
    std::fs::create_dir_all(paths.config_dir()).unwrap();
    std::fs::write(paths.config_file(), "{}").unwrap();

    let out = run(guard_local().arg("run").env(ROOT_VAR, root.path()));
    let stderr = text(&out.stderr);
    assert_eq!(out.status.code(), Some(NOT_SET_UP_EXIT.into()), "{stderr}");
    assert!(
        stderr.contains(&paths.config_file().display().to_string()),
        "{stderr}"
    );
    assert!(stderr.contains("guard-local service install"), "{stderr}");
}

/// `guard-local hook` with an event on stdin, on a laptop with no config and no device: exit 0, nothing on stdout
/// (Claude Code adds a SessionStart hook's stdout to the session), nothing written, the event not echoed.
#[test]
fn hook_with_no_config_and_no_device_exits_0_with_empty_stdout() {
    use std::io::Write;
    let root = tempfile::tempdir().unwrap();
    let mut child = guard_local()
        .arg("hook")
        .env(ROOT_VAR, root.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("guard-local runs");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(
            br#"{"session_id":"s-1","hook_event_name":"SessionStart","secret":"event-text"}"#,
        )
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert_eq!(text(&out.stdout), "");
    assert!(!text(&out.stderr).contains("event-text"));
    assert!(is_empty(root.path()));
}

/// launchd's KeepAlive restarts only a non-zero exit, and has no exit status that stops it, so under launchd a
/// missing config exits 0 and the agent isn't started again every 10 seconds.
#[test]
fn run_under_launchd_with_no_config_exits_0_naming_service_install() {
    let root = tempfile::tempdir().unwrap();
    let out = run(guard_local()
        .arg("run")
        .env(ROOT_VAR, root.path())
        .env(UNDER_LAUNCHD_VAR, "1"));
    assert_eq!(out.status.code(), Some(0));
    let stderr = text(&out.stderr);
    assert!(stderr.contains("guard-local service install"), "{stderr}");
    assert!(is_empty(root.path()));
}

/// Starts `run` on a config, waits for its one log line, sends `signal`, and returns how it exited.
fn run_until(signal: libc::c_int) -> (Option<i32>, String) {
    let root = tempfile::tempdir().unwrap();
    let paths = Paths::at(root.path().to_path_buf()).unwrap();
    let config = Config {
        warden_url: parse_origin("https://warden.test").unwrap(),
        uv: None,
    };
    config::save(&paths, &config).unwrap();

    let mut child = guard_local()
        .arg("run")
        .env(ROOT_VAR, root.path())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stderr = BufReader::new(child.stderr.take().unwrap());
    let mut line = String::new();
    stderr.read_line(&mut line).unwrap();
    assert!(
        line.contains("running"),
        "run didn't log that it's running: {line:?}"
    );
    // SAFETY: kill sends a signal to the child we started; it has no memory effects here.
    assert_eq!(unsafe { libc::kill(child.id() as libc::pid_t, signal) }, 0);
    let status = child.wait().unwrap();
    (status.code(), line)
}

#[test]
fn run_with_a_config_logs_its_version_and_url_and_stops_cleanly_on_sigterm() {
    let (code, line) = run_until(libc::SIGTERM);
    assert_eq!(code, Some(0));
    assert!(
        line.contains(concat!("guard-local ", env!("CARGO_PKG_VERSION"))),
        "{line}"
    );
    assert!(line.contains("https://warden.test"), "{line}");
}

#[test]
fn run_stops_cleanly_on_sigint() {
    let (code, _) = run_until(libc::SIGINT);
    assert_eq!(code, Some(0));
}

/// Runs `login` with `args` under `root` (whose config, when `config` is set, points at a Warden that must not be
/// reached), and returns its stderr after checking it exited 1 having asked Warden nothing. As root (cargo.sh runs
/// the tests as the container's root) the root refusal comes first, so it checks that line instead of `expected`.
fn login_refused(root: &Path, config: bool, args: &[&str], expected: &str) {
    let warden = TcpListener::bind("127.0.0.1:0").unwrap();
    warden.set_nonblocking(true).unwrap();
    if config {
        let paths = Paths::at(root.to_path_buf()).unwrap();
        let url = format!("http://{}", warden.local_addr().unwrap());
        config::save(
            &paths,
            &Config {
                warden_url: parse_origin(&url).unwrap(),
                uv: None,
            },
        )
        .unwrap();
    }
    let out = run(guard_local()
        .arg("login")
        .args(args)
        .env(ROOT_VAR, root)
        .stdin(Stdio::null()));
    let stderr = text(&out.stderr);
    assert_eq!(out.status.code(), Some(1), "{stderr}");
    // SAFETY: geteuid has no preconditions and can't fail.
    let expected = if unsafe { libc::geteuid() } == 0 {
        "not as root"
    } else {
        expected
    };
    assert!(stderr.contains(expected), "{stderr}");
    assert!(
        matches!(warden.accept(), Err(error) if error.kind() == ErrorKind::WouldBlock),
        "login reached Warden"
    );
}

#[test]
fn login_with_no_config_says_not_set_up_before_any_request() {
    let root = tempfile::tempdir().unwrap();
    login_refused(
        root.path(),
        false,
        &["--team", "org_test", "--kind", "company"],
        "guard-local service install",
    );
    assert!(is_empty(root.path()));
}

#[test]
fn login_with_a_malformed_team_is_refused_before_any_request() {
    let root = tempfile::tempdir().unwrap();
    login_refused(
        root.path(),
        true,
        &["--team", "org test!", "--kind", "company"],
        "--team \"org test!\" isn't a Team id",
    );
    // It says where the Team id is (#1222).
    login_refused(
        root.path(),
        true,
        &["--team", "org test!", "--kind", "company"],
        "Your Team id is in Warden: on Me under Connect your laptop, or on Setup under Laptop profiles.",
    );
}
