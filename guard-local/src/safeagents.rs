//! SafeAgents on the laptop (spec #562, slice 15a; docs/research/guard-local.md, rows 10, 12 to 14): installed from
//! its commit pin with `uv`, every file under `Paths::safeagents_dir()`, and kept running by `guard-local run` on its
//! own port in flag mode (`--log-only`), with no judge model. When it can't run, Guard Local carries on without it.

use std::ffi::OsStr;
use std::io;
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::Config;
use crate::paths::Paths;
use crate::report::sha256_file;

/// The SafeAgents commit Guard Local installs. Changing it reinstalls SafeAgents on the next `run`; export
/// `safeagents/constraints.txt` again with it.
pub const SAFEAGENTS_PIN: &str = "be292e11965d866756029c875be31fcceef04be4";

pub const SAFEAGENTS_REPO: &str = "https://github.com/huggingface/safeagents";

/// Where SafeAgents listens: never its default 8787, so a developer's own proxy there is left alone.
pub const SAFEAGENTS_PORT: u16 = 8899;

/// Where SafeAgents sends the model calls it passes.
pub const SAFEAGENTS_UPSTREAM: &str = "https://api.anthropic.com";

/// Test builds only: another upstream for SafeAgents, a stub in the container tests.
pub const TEST_UPSTREAM_VAR: &str = "GUARD_LOCAL_TEST_SAFEAGENTS_UPSTREAM";

/// SafeAgents' locked dependencies at `SAFEAGENTS_PIN`, written beside the install for `uv tool install`.
pub const CONSTRAINTS: &str = include_str!("safeagents/constraints.txt");

/// What to do about a missing `uv`, after `uv not found: ` in `status`.
pub const UV_HINT: &str =
    "install uv (https://docs.astral.sh/uv/), then run `guard-local service install` again";

/// The line `service install` prints when it finds no `uv`.
pub const NO_UV_LINE: &str = "SafeAgents needs uv, which isn't on your PATH or in ~/.local/bin, so Guard Local runs \
                              without it: install uv (https://docs.astral.sh/uv/), then run this install again.";

/// The installed packages whose files the hash covers: SafeAgents' own, from the pin.
const HASHED_PACKAGES: [&str; 2] = ["safeagents", "atif_scan"];

/// The manifest's line for the tool's frozen package list.
const FROZEN_PACKAGES: &str = "frozen-packages.txt";

/// How long a SafeAgents run must last for its next restart to wait only the shortest backoff again.
const STEADY: Duration = Duration::from_secs(60);

/// How often the supervisor looks at its child and its port.
const POLL: Duration = Duration::from_millis(200);

/// How long a stopped SafeAgents (or uv) gets after SIGTERM before SIGKILL.
const STOP_WAIT: Duration = Duration::from_secs(5);

/// Where SafeAgents' files are, all under `Paths::safeagents_dir()`.
#[derive(Debug, Clone)]
pub struct Layout {
    dir: PathBuf,
}

impl Layout {
    pub fn new(paths: &Paths) -> Layout {
        Layout {
            dir: paths.safeagents_dir(),
        }
    }

    /// `UV_TOOL_DIR`: the tool's own virtual environment goes in `safeagents/` here.
    pub fn tool_dir(&self) -> PathBuf {
        self.dir.join("tools")
    }

    /// `UV_TOOL_BIN_DIR`, where uv links the tool's command, so the user's `~/.local/bin` is left alone.
    pub fn bin_dir(&self) -> PathBuf {
        self.dir.join("bin")
    }

    pub fn cache_dir(&self) -> PathBuf {
        self.dir.join("cache")
    }

    /// `UV_PYTHON_INSTALL_DIR`: a Python uv downloads, when the laptop has none it can use.
    pub fn python_dir(&self) -> PathBuf {
        self.dir.join("python")
    }

    /// SafeAgents' journal: every call it flagged, with its arguments.
    pub fn journal(&self) -> PathBuf {
        self.dir.join("journal.jsonl")
    }

    pub fn constraints(&self) -> PathBuf {
        self.dir.join("constraints.txt")
    }

    /// What the supervisor last said about SafeAgents, for `status`.
    pub fn health_file(&self) -> PathBuf {
        self.dir.join("status.json")
    }

    /// The installed SafeAgents' own command, in its virtual environment.
    pub fn executable(&self) -> PathBuf {
        self.tool_dir().join("safeagents/bin/safeagents")
    }

    /// The installed tool's `site-packages`, when it holds SafeAgents.
    pub fn site_packages(&self) -> Option<PathBuf> {
        let lib = self.tool_dir().join("safeagents/lib");
        let mut found: Vec<PathBuf> = std::fs::read_dir(lib)
            .ok()?
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("python"))
            .map(|entry| entry.path().join("site-packages"))
            .filter(|site| site.join("safeagents").is_dir())
            .collect();
        found.sort();
        found.pop()
    }
}

/// `uv` on `search_path` (a `PATH` value), else in `<root>/.local/bin`, where its installer puts it and which a
/// systemd user service doesn't have on its `PATH`. Relative folders are skipped: the path is recorded for the service.
pub fn find_uv(paths: &Paths, search_path: Option<&OsStr>) -> Option<PathBuf> {
    let on_path = search_path.into_iter().flat_map(std::env::split_paths);
    on_path
        .chain([paths.root().join(".local/bin")])
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("uv"))
        .find(|file| is_executable(file))
}

fn is_executable(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(file)
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

/// uv's own variables, each pointing inside `Paths::safeagents_dir()`, so the user's own uv tools are untouched.
pub fn uv_env(layout: &Layout) -> [(&'static str, PathBuf); 4] {
    [
        ("UV_TOOL_DIR", layout.tool_dir()),
        ("UV_TOOL_BIN_DIR", layout.bin_dir()),
        ("UV_CACHE_DIR", layout.cache_dir()),
        ("UV_PYTHON_INSTALL_DIR", layout.python_dir()),
    ]
}

/// `uv tool install` of SafeAgents at `pin`, with the committed constraints.
/// `--force` replaces whatever a stopped or failed install left, as uv otherwise keeps an existing tool.
/// `UV_PYTHON_PREFERENCE=only-managed` gives it uv's own Python, under the folder: the system's Python, which an OS
/// upgrade replaces, would leave the installed tool unable to start.
pub fn install_command(uv: &Path, layout: &Layout, pin: &str) -> Command {
    let mut command = Command::new(uv);
    command
        .args(["tool", "install", "--force", "--constraints"])
        .arg(layout.constraints())
        .arg(format!("git+{SAFEAGENTS_REPO}@{pin}"))
        .envs(uv_env(layout))
        .env("UV_PYTHON_PREFERENCE", "only-managed")
        .env("UV_NO_PROGRESS", "1")
        .stdin(Stdio::null());
    command
}

/// SafeAgents' command line: in flag mode, on `127.0.0.1:SAFEAGENTS_PORT`, its journal under the SafeAgents folder,
/// and no `--judge-url`, so SafeAgents calls no model itself (row 14). Its output goes to Guard Local's log.
pub fn command(layout: &Layout, upstream: &str) -> Command {
    let mut command = Command::new(layout.executable());
    command
        .arg(upstream)
        .arg(listen_address().to_string())
        .args(["--log-only", "--journal"])
        .arg(layout.journal())
        .stdin(Stdio::null());
    command
}

pub fn listen_address() -> SocketAddr {
    SocketAddr::from((Ipv4Addr::LOCALHOST, SAFEAGENTS_PORT))
}

/// The upstream SafeAgents sends calls to: `SAFEAGENTS_UPSTREAM`, or in a test build `TEST_UPSTREAM_VAR`'s value.
pub fn upstream_from(test_var: Option<String>) -> String {
    #[cfg(debug_assertions)]
    if let Some(upstream) = test_var.filter(|value| !value.is_empty()) {
        return upstream;
    }
    #[cfg(not(debug_assertions))]
    let _ = test_var;
    SAFEAGENTS_UPSTREAM.to_owned()
}

/// `upstream_from` this process's environment.
pub fn upstream() -> String {
    upstream_from(std::env::var(TEST_UPSTREAM_VAR).ok())
}

/// The commit the installed SafeAgents came from, from its `direct_url.json`.
pub fn installed_pin(layout: &Layout) -> Option<String> {
    let lib = layout.tool_dir().join("safeagents/lib");
    std::fs::read_dir(lib)
        .ok()?
        .filter_map(Result::ok)
        .map(|python| python.path().join("site-packages"))
        .filter_map(|site| std::fs::read_dir(site).ok())
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            name.starts_with("safeagents-") && name.ends_with(".dist-info")
        })
        .find_map(|dist_info| {
            let text = std::fs::read_to_string(dist_info.path().join("direct_url.json")).ok()?;
            let json: serde_json::Value = serde_json::from_str(&text).ok()?;
            json["vcs_info"]["commit_id"].as_str().map(str::to_owned)
        })
}

/// Why a step of the supervisor didn't finish.
#[derive(Debug, PartialEq, Eq)]
pub enum Halt {
    /// `run` is stopping.
    Stopped,
    /// It failed, and why.
    Failed(String),
}

/// Installs SafeAgents at `pin` when nothing is installed or another pin is: `Ok(true)` when it ran uv.
pub fn ensure_installed(uv: &Path, layout: &Layout, pin: &str, stop: &Stop) -> Result<bool, Halt> {
    if installed_pin(layout).as_deref() == Some(pin) {
        return Ok(false);
    }
    let failed = |what: &str, error: io::Error| Halt::Failed(format!("couldn't {what}: {error}"));
    std::fs::create_dir_all(&layout.dir)
        .map_err(|error| failed(&format!("make {}", layout.dir.display()), error))?;
    std::fs::write(layout.constraints(), CONSTRAINTS)
        .map_err(|error| failed(&format!("write {}", layout.constraints().display()), error))?;
    eprintln!(
        "guard-local: installing SafeAgents at {pin} with {}",
        uv.display()
    );
    let mut child = install_command(uv, layout, pin)
        .spawn()
        .map_err(|error| failed(&format!("run uv at {}", uv.display()), error))?;
    let status = wait_or_stop(&mut child, stop)?;
    if !status.success() {
        return Err(Halt::Failed(format!(
            "`uv tool install` failed ({status}); its output is above in Guard Local's log"
        )));
    }
    match installed_pin(layout) {
        Some(installed) if installed == pin => Ok(true),
        installed => Err(Halt::Failed(format!(
            "`uv tool install` finished, but SafeAgents isn't installed at {pin} (found {})",
            installed.as_deref().unwrap_or("none")
        ))),
    }
}

/// The sha256 of the installed SafeAgents' manifest, `None` when it isn't installed.
pub fn installed_hash(layout: &Layout) -> Option<io::Result<String>> {
    layout.site_packages().map(|site| manifest_hash(&site))
}

/// The manifest Warden's hash is taken of (research row 10): a `<path>  <sha256>` line for every file of the
/// `safeagents` and `atif_scan` packages under `site_packages`, and one for the tool's frozen package list (each
/// installed distribution's `name==version`), sorted byte-wise as `LC_ALL=C sort` does. Python's bytecode caches are
/// left out (Python writes them as it runs), and so are the `.dist-info` folders (their RECORD and WHEEL change with
/// the uv and hatchling that installed them) and `bin/safeagents`.
pub fn manifest(site_packages: &Path) -> io::Result<String> {
    let mut lines = Vec::new();
    for package in HASHED_PACKAGES {
        list_files(site_packages, &site_packages.join(package), &mut lines)?;
    }
    let frozen = frozen_packages(site_packages)?;
    lines.push(format!(
        "{FROZEN_PACKAGES}  {}",
        sha256_hex(frozen.as_bytes())
    ));
    lines.sort();
    Ok(lines.into_iter().map(|line| line + "\n").collect())
}

/// A `<path>  <sha256>` line for each file under `dir`, its path relative to `site_packages`; bytecode left out.
fn list_files(site_packages: &Path, dir: &Path, lines: &mut Vec<String>) -> io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let (path, kind) = (entry.path(), entry.file_type()?);
        let name = entry.file_name();
        if kind.is_dir() && name != "__pycache__" {
            list_files(site_packages, &path, lines)?;
        } else if kind.is_file() && path.extension().is_none_or(|extension| extension != "pyc") {
            let relative = path.strip_prefix(site_packages).unwrap_or(&path);
            lines.push(format!(
                "{}  {}",
                relative.to_string_lossy(),
                sha256_file(&path)?
            ));
        }
    }
    Ok(())
}

/// The tool's frozen package list: `name==version` for each `.dist-info` folder in `site_packages`, sorted, one a line.
fn frozen_packages(site_packages: &Path) -> io::Result<String> {
    let mut packages = Vec::new();
    for entry in std::fs::read_dir(site_packages)? {
        let name = entry?.file_name();
        let name = name.to_string_lossy();
        if let Some((package, version)) = name
            .strip_suffix(".dist-info")
            .and_then(|stem| stem.split_once('-'))
        {
            packages.push(format!("{package}=={version}\n"));
        }
    }
    packages.sort();
    Ok(packages.concat())
}

pub fn manifest_hash(site_packages: &Path) -> io::Result<String> {
    manifest(site_packages).map(|text| sha256_hex(text.as_bytes()))
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// What the supervisor last said about SafeAgents, kept in `Layout::health_file` for `status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Health {
    Starting,
    Running,
    NotRunning { reason: String },
}

/// Writes the health file whole (a new file renamed over the old), so `status` never reads half of one.
pub fn write_health(layout: &Layout, health: &Health) -> io::Result<()> {
    std::fs::create_dir_all(&layout.dir)?;
    let file = layout.health_file();
    let written = file.with_extension("json.new");
    std::fs::write(
        &written,
        serde_json::to_string(health).map_err(io::Error::other)?,
    )?;
    std::fs::rename(written, file)
}

pub fn read_health(layout: &Layout) -> Option<Health> {
    let text = std::fs::read_to_string(layout.health_file()).ok()?;
    serde_json::from_str(&text).ok()
}

/// `status`'s `safeagents:` line, after the colon: from the config's `uv`, whether the service runs, and what its
/// supervisor last said. A SafeAgents that runs says so even when its `uv` has gone since: only installing needs it.
pub fn status_line(paths: &Paths, config: Option<&Config>, service_running: bool) -> String {
    let Some(config) = config else {
        return "not running: not set up".to_owned();
    };
    let health = if service_running {
        read_health(&Layout::new(paths))
    } else {
        None
    };
    let has_uv = config.uv.as_deref().is_some_and(is_executable);
    match health {
        Some(Health::Running) => format!("running on {} (flag)", listen_address()),
        _ if !has_uv => format!("uv not found: {UV_HINT}"),
        _ if !service_running => "not running: the service isn't running".to_owned(),
        Some(Health::NotRunning { reason }) => format!("not running: {reason}"),
        Some(Health::Starting) | None => "starting".to_owned(),
    }
}

/// The wait before the next restart or install: 1 s, doubling to a minute.
#[derive(Debug)]
pub struct Backoff {
    next: Duration,
}

const FIRST_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(60);

impl Backoff {
    pub fn new() -> Backoff {
        Backoff {
            next: FIRST_BACKOFF,
        }
    }

    pub fn next_wait(&mut self) -> Duration {
        let wait = self.next;
        self.next = (wait * 2).min(MAX_BACKOFF);
        wait
    }

    pub fn reset(&mut self) {
        self.next = FIRST_BACKOFF;
    }
}

impl Default for Backoff {
    fn default() -> Self {
        Backoff::new()
    }
}

/// The supervisor's side of its stop: `run` drops or sends on the other end.
pub struct Stop(Receiver<()>);

impl Stop {
    pub fn channel() -> (Sender<()>, Stop) {
        let (sender, receiver) = mpsc::channel();
        (sender, Stop(receiver))
    }

    /// Waits up to `wait`; `true` when `run` is stopping.
    pub fn wait(&self, wait: Duration) -> bool {
        !matches!(self.0.recv_timeout(wait), Err(RecvTimeoutError::Timeout))
    }
}

/// Waits for `child` to exit, or stops it (SIGTERM, then SIGKILL after `STOP_WAIT`) when `run` is stopping.
fn wait_or_stop(child: &mut Child, stop: &Stop) -> Result<ExitStatus, Halt> {
    loop {
        if let Some(status) = exited(child) {
            return Ok(status);
        }
        if stop.wait(POLL) {
            terminate(child);
            return Err(Halt::Stopped);
        }
    }
}

/// The child's exit status once it has exited. An error asking counts as an exit: there's nothing left to watch.
fn exited(child: &mut Child) -> Option<ExitStatus> {
    match child.try_wait() {
        Ok(status) => status,
        Err(_) => child.wait().ok(),
    }
}

/// SIGTERM, then SIGKILL when it hasn't exited after `STOP_WAIT`; reaped either way.
fn terminate(child: &mut Child) {
    if let Ok(pid) = libc::pid_t::try_from(child.id()) {
        // SAFETY: kill has no memory preconditions; the child isn't reaped yet, so its pid is still its own.
        unsafe { libc::kill(pid, libc::SIGTERM) };
    }
    let deadline = Instant::now() + STOP_WAIT;
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// SafeAgents' supervisor, on its own thread beside the reporter.
pub struct Supervisor {
    stop: Sender<()>,
    thread: Option<JoinHandle<()>>,
}

impl Supervisor {
    /// Starts the supervisor: with no usable `uv` it says so in the log and in the health file, and starts nothing.
    pub fn start(paths: &Paths, uv: Option<PathBuf>, upstream: String) -> io::Result<Supervisor> {
        let layout = Layout::new(paths);
        let (sender, stop) = Stop::channel();
        let Some(uv) = uv else {
            eprintln!("guard-local: SafeAgents won't run: uv not found: {UV_HINT}");
            let reason = format!("uv not found: {UV_HINT}");
            log_health(&layout, &Health::NotRunning { reason });
            return Ok(Supervisor {
                stop: sender,
                thread: None,
            });
        };
        let thread = std::thread::Builder::new()
            .name("safeagents".to_owned())
            .spawn(move || supervise(&layout, &uv, &upstream, &stop))?;
        Ok(Supervisor {
            stop: sender,
            thread: Some(thread),
        })
    }

    /// Stops SafeAgents (or an install under way) and waits for the supervisor to end.
    pub fn stop(mut self) {
        let _ = self.stop.send(());
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Writes the health file; a failure only goes to the log, as `status` is all it serves.
fn log_health(layout: &Layout, health: &Health) {
    if let Err(error) = write_health(layout, health) {
        eprintln!(
            "guard-local: couldn't write {}: {error}",
            layout.health_file().display()
        );
    }
}

/// Installs SafeAgents if needed, runs it, and starts it again when it exits, each retry after the backoff, until
/// `run` stops; then SafeAgents (or uv) is stopped too.
fn supervise(layout: &Layout, uv: &Path, upstream: &str, stop: &Stop) {
    let mut backoff = Backoff::new();
    loop {
        log_health(layout, &Health::Starting);
        let why = match ensure_installed(uv, layout, SAFEAGENTS_PIN, stop) {
            Err(Halt::Stopped) => break,
            Err(Halt::Failed(why)) => format!("couldn't install it: {why}"),
            Ok(_) => {
                let started = Instant::now();
                let ran = run_once(layout, upstream, stop);
                if started.elapsed() >= STEADY {
                    backoff.reset();
                }
                match ran {
                    Err(Halt::Stopped) => break,
                    Err(Halt::Failed(why)) => why,
                    Ok(status) => format!("it exited ({status})"),
                }
            }
        };
        let wait = backoff.next_wait();
        let reason = format!("{why}; trying again in {}s", wait.as_secs());
        eprintln!("guard-local: SafeAgents isn't running: {reason}");
        log_health(layout, &Health::NotRunning { reason });
        if stop.wait(wait) {
            break;
        }
    }
    log_health(
        layout,
        &Health::NotRunning {
            reason: "stopped with Guard Local".to_owned(),
        },
    );
}

/// Starts SafeAgents, says it's running once its port answers, and waits for it to exit.
fn run_once(layout: &Layout, upstream: &str, stop: &Stop) -> Result<ExitStatus, Halt> {
    let mut child = command(layout, upstream).spawn().map_err(|error| {
        Halt::Failed(format!(
            "couldn't start {}: {error}",
            layout.executable().display()
        ))
    })?;
    eprintln!(
        "guard-local: SafeAgents started (pid {}), for {} upstream {upstream}",
        child.id(),
        listen_address()
    );
    loop {
        if let Some(status) = exited(&mut child) {
            return Ok(status);
        }
        if TcpStream::connect_timeout(&listen_address(), POLL).is_ok() {
            eprintln!("guard-local: SafeAgents answers on {}", listen_address());
            log_health(layout, &Health::Running);
            break;
        }
        if stop.wait(POLL) {
            terminate(&mut child);
            return Err(Halt::Stopped);
        }
    }
    wait_or_stop(&mut child, stop)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const OTHER_PIN: &str = "0123456789abcdef0123456789abcdef01234567";

    fn paths(root: &Path) -> Paths {
        Paths::at(root.to_path_buf()).unwrap()
    }

    fn args(command: &Command) -> Vec<String> {
        command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    fn executable(file: &Path, text: &str) {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
        std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn safeagents_listens_on_its_own_port_not_its_default() {
        assert_ne!(SAFEAGENTS_PORT, 8787);
    }

    #[test]
    fn the_command_runs_the_installed_safeagents_in_flag_mode_on_its_port_with_no_judge() {
        let layout = Layout::new(&paths(Path::new("/r")));
        let command = command(&layout, SAFEAGENTS_UPSTREAM);
        assert_eq!(
            command.get_program(),
            "/r/.local/state/guard-local/safeagents/tools/safeagents/bin/safeagents"
        );
        assert_eq!(
            args(&command),
            [
                "https://api.anthropic.com",
                "127.0.0.1:8899",
                "--log-only",
                "--journal",
                "/r/.local/state/guard-local/safeagents/journal.jsonl",
            ]
        );
        assert!(
            !args(&command).iter().any(|arg| arg.starts_with("--judge")),
            "{:?}",
            args(&command)
        );
    }

    #[test]
    fn the_upstream_is_anthropic_unless_the_test_variable_is_set() {
        assert_eq!(upstream_from(None), "https://api.anthropic.com");
        assert_eq!(
            upstream_from(Some(String::new())),
            "https://api.anthropic.com"
        );
        assert_eq!(
            upstream_from(Some("http://127.0.0.1:18081".to_owned())),
            "http://127.0.0.1:18081"
        );
    }

    #[test]
    fn the_install_uses_the_pin_and_the_constraints_with_uv_s_dirs_under_the_root() {
        let root = Path::new("/r");
        let layout = Layout::new(&paths(root));
        let command = install_command(Path::new("/opt/uv/bin/uv"), &layout, SAFEAGENTS_PIN);
        assert_eq!(command.get_program(), "/opt/uv/bin/uv");
        assert_eq!(
            args(&command),
            [
                "tool",
                "install",
                "--force",
                "--constraints",
                "/r/.local/state/guard-local/safeagents/constraints.txt",
                "git+https://github.com/huggingface/safeagents@be292e11965d866756029c875be31fcceef04be4",
            ]
        );
        let envs: Vec<(String, PathBuf)> = command
            .get_envs()
            .filter_map(|(name, value)| {
                Some((name.to_string_lossy().into_owned(), PathBuf::from(value?)))
            })
            .filter(|(name, _)| name.ends_with("_DIR"))
            .collect();
        let dir = paths(root).safeagents_dir();
        assert_eq!(
            envs.iter()
                .map(|(name, _)| name.as_str())
                .collect::<Vec<_>>(),
            [
                "UV_CACHE_DIR",
                "UV_PYTHON_INSTALL_DIR",
                "UV_TOOL_BIN_DIR",
                "UV_TOOL_DIR"
            ]
        );
        for (name, value) in &envs {
            assert!(value.starts_with(&dir), "{name}={}", value.display());
        }
        // Its own Python, under the folder too: a system Python an OS upgrade replaces would break the install.
        let preference = command
            .get_envs()
            .find(|(name, _)| *name == "UV_PYTHON_PREFERENCE")
            .and_then(|(_, value)| value);
        assert_eq!(preference, Some(OsStr::new("only-managed")));
    }

    /// A fake `uv` that records its arguments in `<root>/uv-calls`, and leaves an install of the pin it was asked for
    /// where uv would, under `UV_TOOL_DIR`.
    fn fake_uv(root: &Path) -> PathBuf {
        let uv = root.join("fake/uv");
        executable(
            &uv,
            &format!(
                "#!/bin/sh\n\
                 echo \"$*\" >> '{}'\n\
                 for last; do :; done\n\
                 dir=\"$UV_TOOL_DIR/safeagents/lib/python3.12/site-packages/safeagents-0.0.1.dist-info\"\n\
                 mkdir -p \"$dir\"\n\
                 printf '{{\"vcs_info\":{{\"vcs\":\"git\",\"commit_id\":\"%s\"}}}}' \"${{last##*@}}\" > \"$dir/direct_url.json\"\n",
                root.join("uv-calls").display()
            ),
        );
        uv
    }

    fn uv_calls(root: &Path) -> Vec<String> {
        std::fs::read_to_string(root.join("uv-calls"))
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn the_first_run_installs_the_pin_the_same_pin_again_does_not_and_a_changed_pin_does() {
        let dir = tempfile::tempdir().unwrap();
        let uv = fake_uv(dir.path());
        let layout = Layout::new(&paths(dir.path()));
        let (_keep, stop) = Stop::channel();

        assert_eq!(installed_pin(&layout), None);
        assert_eq!(
            ensure_installed(&uv, &layout, SAFEAGENTS_PIN, &stop),
            Ok(true)
        );
        let calls = uv_calls(dir.path());
        assert_eq!(calls.len(), 1, "{calls:?}");
        assert_eq!(
            calls[0],
            format!(
                "tool install --force --constraints {} git+{SAFEAGENTS_REPO}@{SAFEAGENTS_PIN}",
                layout.constraints().display()
            )
        );
        assert_eq!(
            std::fs::read_to_string(layout.constraints()).unwrap(),
            CONSTRAINTS
        );
        assert_eq!(installed_pin(&layout).as_deref(), Some(SAFEAGENTS_PIN));

        assert_eq!(
            ensure_installed(&uv, &layout, SAFEAGENTS_PIN, &stop),
            Ok(false)
        );
        assert_eq!(uv_calls(dir.path()).len(), 1);

        assert_eq!(ensure_installed(&uv, &layout, OTHER_PIN, &stop), Ok(true));
        let calls = uv_calls(dir.path());
        assert_eq!(calls.len(), 2, "{calls:?}");
        assert!(calls[1].ends_with(&format!("@{OTHER_PIN}")), "{calls:?}");
        assert_eq!(installed_pin(&layout).as_deref(), Some(OTHER_PIN));
    }

    #[test]
    fn an_install_uv_fails_is_an_error_saying_so() {
        let dir = tempfile::tempdir().unwrap();
        let uv = dir.path().join("fake/uv");
        executable(&uv, "#!/bin/sh\necho 'no network' >&2\nexit 2\n");
        let layout = Layout::new(&paths(dir.path()));
        let (_keep, stop) = Stop::channel();
        let Err(Halt::Failed(why)) = ensure_installed(&uv, &layout, SAFEAGENTS_PIN, &stop) else {
            panic!("expected a failure");
        };
        assert!(why.contains("uv tool install"), "{why}");
    }

    #[test]
    fn an_install_with_no_uv_there_is_an_error_naming_it() {
        let dir = tempfile::tempdir().unwrap();
        let uv = dir.path().join("gone/uv");
        let layout = Layout::new(&paths(dir.path()));
        let (_keep, stop) = Stop::channel();
        let Err(Halt::Failed(why)) = ensure_installed(&uv, &layout, SAFEAGENTS_PIN, &stop) else {
            panic!("expected a failure");
        };
        assert!(why.contains(&uv.display().to_string()), "{why}");
    }

    #[test]
    fn an_install_that_leaves_another_pin_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let uv = dir.path().join("fake/uv");
        executable(&uv, "#!/bin/sh\nexit 0\n");
        let layout = Layout::new(&paths(dir.path()));
        let (_keep, stop) = Stop::channel();
        let Err(Halt::Failed(why)) = ensure_installed(&uv, &layout, SAFEAGENTS_PIN, &stop) else {
            panic!("expected a failure");
        };
        assert!(why.contains(SAFEAGENTS_PIN), "{why}");
    }

    #[test]
    fn a_stop_during_an_install_stops_uv() {
        let dir = tempfile::tempdir().unwrap();
        let uv = dir.path().join("fake/uv");
        executable(&uv, "#!/bin/sh\nexec sleep 30\n");
        let layout = Layout::new(&paths(dir.path()));
        let (sender, stop) = Stop::channel();
        sender.send(()).unwrap();
        let started = Instant::now();
        assert_eq!(
            ensure_installed(&uv, &layout, SAFEAGENTS_PIN, &stop),
            Err(Halt::Stopped)
        );
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn uv_is_found_on_the_path_first_then_in_the_root_s_local_bin() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        let on_path = dir.path().join("tools");
        let local_bin = dir.path().join(".local/bin");
        executable(&on_path.join("uv"), "#!/bin/sh\n");
        executable(&local_bin.join("uv"), "#!/bin/sh\n");
        let search = std::env::join_paths([dir.path().join("empty"), on_path.clone()]).unwrap();
        assert_eq!(find_uv(&paths, Some(&search)), Some(on_path.join("uv")));
        assert_eq!(
            find_uv(&paths, Some(OsStr::new("/nowhere"))),
            Some(local_bin.join("uv"))
        );
        assert_eq!(find_uv(&paths, None), Some(local_bin.join("uv")));
    }

    #[test]
    fn a_uv_that_is_not_executable_or_on_a_relative_path_is_not_found() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        let folder = dir.path().join("tools");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("uv"), "not a program").unwrap();
        assert_eq!(find_uv(&paths, Some(folder.as_os_str())), None);
        assert_eq!(find_uv(&paths, Some(OsStr::new("relative/bin"))), None);
    }

    /// An installed tool, laid out as uv lays one out: SafeAgents, atif_scan, another package, their `.dist-info`
    /// folders, bytecode, and the tool's command.
    fn fixture(root: &Path) -> PathBuf {
        let tool = root.join("tool");
        let site = tool.join("lib/python3.12/site-packages");
        let files = [
            ("safeagents/__init__.py", "init"),
            ("safeagents/cli.py", "def main(): pass\n"),
            ("safeagents/__pycache__/cli.cpython-312.pyc", "bytecode"),
            ("atif_scan/__init__.py", "abc"),
            ("atif_scan/rules/shell.py", "rules"),
            ("rich/__init__.py", "rich"),
            ("safeagents-0.0.1.dist-info/RECORD", "record"),
            (
                "safeagents-0.0.1.dist-info/WHEEL",
                "Generator: hatchling 1.33.0\n",
            ),
            ("atif_scan-0.8.15.dist-info/RECORD", "record"),
            ("rich-15.0.0.dist-info/RECORD", "record"),
        ];
        for (file, text) in files {
            let path = site.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        executable(&tool.join("bin/safeagents"), "#!/usr/bin/python\n");
        site
    }

    #[test]
    fn the_manifest_lists_the_packages_files_and_the_frozen_list_sorted() {
        let dir = tempfile::tempdir().unwrap();
        let site = fixture(dir.path());
        let frozen = sha256_hex(b"atif_scan==0.8.15\nrich==15.0.0\nsafeagents==0.0.1\n");
        let expected = format!(
            "atif_scan/__init__.py  {}\n\
             atif_scan/rules/shell.py  {}\n\
             {FROZEN_PACKAGES}  {frozen}\n\
             safeagents/__init__.py  {}\n\
             safeagents/cli.py  {}\n",
            crate::test_support::laptop::ABC_SHA256,
            sha256_hex(b"rules"),
            sha256_hex(b"init"),
            sha256_hex(b"def main(): pass\n"),
        );
        assert_eq!(manifest(&site).unwrap(), expected);
        assert_eq!(
            manifest_hash(&site).unwrap(),
            sha256_hex(expected.as_bytes())
        );
    }

    #[test]
    fn record_bin_safeagents_bytecode_and_other_packages_files_leave_the_hash_alone() {
        let dir = tempfile::tempdir().unwrap();
        let site = fixture(dir.path());
        let before = manifest_hash(&site).unwrap();
        for file in [
            "safeagents-0.0.1.dist-info/RECORD",
            "safeagents-0.0.1.dist-info/WHEEL",
            "safeagents/__pycache__/cli.cpython-312.pyc",
            "rich/__init__.py",
        ] {
            std::fs::write(site.join(file), "changed").unwrap();
        }
        std::fs::write(dir.path().join("tool/bin/safeagents"), "changed").unwrap();
        assert_eq!(manifest_hash(&site).unwrap(), before);
    }

    #[test]
    fn a_changed_file_or_package_version_changes_the_hash() {
        let dir = tempfile::tempdir().unwrap();
        let site = fixture(dir.path());
        let before = manifest_hash(&site).unwrap();
        std::fs::write(site.join("atif_scan/rules/shell.py"), "other rules").unwrap();
        let changed_file = manifest_hash(&site).unwrap();
        assert_ne!(changed_file, before);
        std::fs::rename(
            site.join("rich-15.0.0.dist-info"),
            site.join("rich-15.0.1.dist-info"),
        )
        .unwrap();
        assert_ne!(manifest_hash(&site).unwrap(), changed_file);
    }

    #[test]
    fn the_installed_hash_is_the_installed_tools_manifest_hash_or_none() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(&paths(dir.path()));
        assert!(installed_hash(&layout).is_none());
        let installed = fixture(&layout.tool_dir().join("safeagents").join("x"));
        // The fixture's tool folder is one level down: move its lib folder to where uv puts it.
        std::fs::rename(
            layout.tool_dir().join("safeagents/x/tool/lib"),
            layout.tool_dir().join("safeagents/lib"),
        )
        .unwrap();
        let site = layout.site_packages().unwrap();
        assert!(
            site.ends_with("lib/python3.12/site-packages"),
            "{}",
            site.display()
        );
        assert!(!installed.exists());
        assert_eq!(
            installed_hash(&layout).unwrap().unwrap(),
            manifest_hash(&site).unwrap()
        );
    }

    #[test]
    fn the_backoff_doubles_to_a_minute_and_starts_again_after_a_reset() {
        let mut backoff = Backoff::new();
        let waits: Vec<u64> = (0..8).map(|_| backoff.next_wait().as_secs()).collect();
        assert_eq!(waits, [1, 2, 4, 8, 16, 32, 60, 60]);
        backoff.reset();
        assert_eq!(backoff.next_wait(), Duration::from_secs(1));
    }

    #[test]
    fn health_written_reads_back() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(&paths(dir.path()));
        assert_eq!(read_health(&layout), None);
        let health = Health::NotRunning {
            reason: "it exited".to_owned(),
        };
        write_health(&layout, &health).unwrap();
        assert_eq!(read_health(&layout), Some(health));
    }

    fn config(uv: Option<PathBuf>) -> Config {
        Config {
            warden_url: crate::origin::parse_origin("https://warden.test").unwrap(),
            uv,
        }
    }

    #[test]
    fn the_status_line_says_uv_not_found_with_no_uv_recorded_or_none_there() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        let expected = format!("uv not found: {UV_HINT}");
        for running in [false, true] {
            assert_eq!(status_line(&paths, Some(&config(None)), running), expected);
            let gone = Some(dir.path().join("gone/uv"));
            assert_eq!(status_line(&paths, Some(&config(gone)), running), expected);
        }
    }

    #[test]
    fn the_status_line_follows_the_service_and_the_supervisor() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        let layout = Layout::new(&paths);
        let uv = dir.path().join("bin/uv");
        executable(&uv, "#!/bin/sh\n");
        let config = config(Some(uv));
        let line = |running| status_line(&paths, Some(&config), running);

        assert_eq!(status_line(&paths, None, false), "not running: not set up");
        assert_eq!(line(false), "not running: the service isn't running");
        assert_eq!(line(true), "starting");
        write_health(&layout, &Health::Starting).unwrap();
        assert_eq!(line(true), "starting");
        write_health(&layout, &Health::Running).unwrap();
        assert_eq!(line(true), "running on 127.0.0.1:8899 (flag)");
        assert_eq!(line(false), "not running: the service isn't running");
        write_health(
            &layout,
            &Health::NotRunning {
                reason: "it exited (exit status: 1); trying again in 2s".to_owned(),
            },
        )
        .unwrap();
        assert_eq!(
            line(true),
            "not running: it exited (exit status: 1); trying again in 2s"
        );
    }

    #[test]
    fn a_running_safeagents_says_running_even_when_uv_has_gone_since() {
        // Running SafeAgents doesn't need uv; only installing it does.
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        write_health(&Layout::new(&paths), &Health::Running).unwrap();
        let config = config(Some(dir.path().join("gone/uv")));
        assert_eq!(
            status_line(&paths, Some(&config), true),
            "running on 127.0.0.1:8899 (flag)"
        );
    }

    #[test]
    fn a_stop_while_waiting_on_a_child_stops_it() {
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        let (sender, stop) = Stop::channel();
        sender.send(()).unwrap();
        let started = Instant::now();
        assert_eq!(wait_or_stop(&mut child, &stop), Err(Halt::Stopped));
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(child.try_wait().unwrap().is_some());
    }

    #[test]
    fn a_child_that_exits_is_its_exit_status() {
        let mut child = Command::new("sh").args(["-c", "exit 3"]).spawn().unwrap();
        let (_keep, stop) = Stop::channel();
        let status = wait_or_stop(&mut child, &stop).unwrap();
        assert_eq!(status.code(), Some(3));
    }
}
