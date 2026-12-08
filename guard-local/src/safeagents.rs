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
use crate::langfuse::TraceWiring;
use crate::model_path;
use crate::paths::Paths;
use crate::report::sha256_file;

pub mod journal;

/// The SafeAgents commit Guard Local installs. Changing it reinstalls SafeAgents on the next `run`; export
/// `safeagents/constraints.txt` again with it.
pub const SAFEAGENTS_PIN: &str = "be292e11965d866756029c875be31fcceef04be4";

pub const SAFEAGENTS_REPO: &str = "https://github.com/huggingface/safeagents";

/// The Python uv installs SafeAgents with (uv's own build of it): the one Warden's accepted hash was measured with
/// (`ACCEPTED_RELEASE_HASHES.safeagents`). Changing it needs that hash measured again.
pub const SAFEAGENTS_PYTHON: &str = "3.14.8";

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

/// How often a running SafeAgents' supervisor reads `model_path`'s inputs again: a login, or a base URL the
/// developer sets in user settings, counts within this (the ticket allows 5 s).
const RECHECK: Duration = Duration::from_secs(1);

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

    /// The journal entries the hook has sent as SafeAgents checks, so none goes twice (`journal::take_check`).
    pub fn sent_checks_file(&self) -> PathBuf {
        self.dir.join("sent-checks.json")
    }

    /// Held while a hook run reads the journal and records an entry as sent.
    pub fn sent_checks_lock(&self) -> PathBuf {
        self.dir.join("sent-checks.lock")
    }

    pub fn constraints(&self) -> PathBuf {
        self.dir.join("constraints.txt")
    }

    /// What the supervisor last said about SafeAgents, for `status`.
    pub fn health_file(&self) -> PathBuf {
        self.dir.join("status.json")
    }

    /// The pin of the last install that finished and was checked: written after uv, removed before it.
    pub fn installed_mark(&self) -> PathBuf {
        self.dir.join("installed-pin")
    }

    /// The installed SafeAgents' own command, in its virtual environment.
    pub fn executable(&self) -> PathBuf {
        self.tool_dir().join("safeagents/bin/safeagents")
    }

    /// The installed tool's `site-packages`: the one `lib/python*` folder holding SafeAgents, or `None` when no
    /// folder or more than one does. The pin and the hash both read this folder, so they never disagree.
    pub fn site_packages(&self) -> Option<PathBuf> {
        let lib = self.tool_dir().join("safeagents/lib");
        let mut found = std::fs::read_dir(lib)
            .ok()?
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("python"))
            .map(|entry| entry.path().join("site-packages"))
            .filter(|site| site.join("safeagents").is_dir());
        let only = found.next()?;
        found.next().is_none().then_some(only)
    }
}

/// `uv` on `search_path` (a `PATH` value), else in `<root>/.local/bin`, where its installer puts it and which a
/// systemd user service doesn't have on its `PATH`. Relative folders are skipped: the path is recorded for the service.
pub fn find_uv(paths: &Paths, search_path: Option<&OsStr>) -> Option<PathBuf> {
    let on_path = search_path.into_iter().flat_map(std::env::split_paths);
    on_path
        .chain([paths.root().join(".local/bin")])
        .map(|dir| dir.join("uv"))
        .find(|uv| usable_uv(uv))
}

/// A recorded `uv` the service can run: an absolute path to an executable file. A relative one (only a hand edit
/// records one) counts as none, as the service runs from another folder than the one it's executable from.
pub fn usable_uv(uv: &Path) -> bool {
    uv.is_absolute() && is_executable(uv)
}

pub fn is_executable(file: &Path) -> bool {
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

/// `uv tool install` of SafeAgents at `pin`, with the committed constraints and `SAFEAGENTS_PYTHON`.
/// `--force` replaces whatever a stopped or failed install left, as uv otherwise keeps an existing tool.
/// `UV_PYTHON_PREFERENCE=only-managed` gives it uv's own Python, under the folder: the system's Python, which an OS
/// upgrade replaces, would leave the installed tool unable to start. `UV_NO_CONFIG` keeps the user's `uv.toml` (an
/// index, a Python preference) from changing what's installed, and so its hash.
pub fn install_command(uv: &Path, layout: &Layout, pin: &str) -> Command {
    let mut command = Command::new(uv);
    command
        .args(["tool", "install", "--force", "--python", SAFEAGENTS_PYTHON])
        .arg("--constraints")
        .arg(layout.constraints())
        .arg(format!("git+{SAFEAGENTS_REPO}@{pin}"))
        .envs(uv_env(layout))
        .env("UV_PYTHON_PREFERENCE", "only-managed")
        .env("UV_NO_CONFIG", "1")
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

/// The `ANTHROPIC_BASE_URL` that sends Claude Code's model calls through SafeAgents: Guard Local's own value in user
/// settings, as it writes it. A value counts as Guard Local's when `is_base_url` says so.
pub fn base_url() -> String {
    format!("http://{}", listen_address())
}

/// Whether a base URL is Guard Local's own: one that parses to the same URL as `base_url()`, as Claude Code reads it,
/// so a trailing `/` or the scheme's case still counts (#985). Another scheme, host, port or path doesn't, nor a user
/// name, password, query or fragment, nor `localhost`: SafeAgents listens on 127.0.0.1 only (`listen_address`), and
/// `localhost` may resolve to ::1.
pub fn is_base_url(value: &str) -> bool {
    let ours = url::Url::parse(&base_url()).expect("base_url is a URL");
    url::Url::parse(value).is_ok_and(|url| url == ours)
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

/// The commit the installed SafeAgents came from, from its `direct_url.json` in `Layout::site_packages`.
pub fn installed_pin(layout: &Layout) -> Option<String> {
    std::fs::read_dir(layout.site_packages()?)
        .ok()?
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

/// The pin of the last install that finished and was checked, from `Layout::installed_mark`. None while an install
/// runs, after one failed or stopped partway, or before the first.
pub fn complete_pin(layout: &Layout) -> Option<String> {
    let text = std::fs::read_to_string(layout.installed_mark()).ok()?;
    Some(text.trim().to_owned()).filter(|pin| !pin.is_empty())
}

/// Marks the install at `pin` complete, once uv has finished and the pin is checked.
pub fn mark_installed(layout: &Layout, pin: &str) -> io::Result<()> {
    make_dir(layout)?;
    std::fs::write(layout.installed_mark(), pin)
}

/// The SafeAgents folder, made (or kept) open to its user only: SafeAgents' journal in it can hold secrets.
fn make_dir(layout: &Layout) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&layout.dir)?;
    std::fs::set_permissions(&layout.dir, std::fs::Permissions::from_mode(0o700))
}

/// What `run` does first, before anything else can fail: takes out a base URL and trace variables of Guard Local's a
/// killed run left, as SafeAgents isn't running yet and the relay isn't listening. Logs only a change, or a value it
/// couldn't take out; a value of anyone else's stays.
pub fn take_ours_out_at_start(paths: &Paths) {
    for line in taken_out_at_start(paths) {
        eprintln!("guard-local: {line}");
    }
}

/// `take_ours_out_at_start`'s lines.
fn taken_out_at_start(paths: &Paths) -> Vec<String> {
    let applied = model_path::apply(paths, &Health::Starting);
    let file = model_path::shown_file(applied.file.as_deref());
    let mut lines = Vec::new();
    let model_calls_busy = applied.change == model_path::Change::Busy;
    match applied.change {
        model_path::Change::Removed => lines.push(format!(
            "Claude Code's model calls: took Guard Local's ANTHROPIC_BASE_URL out of {file}, left by an earlier run"
        )),
        model_path::Change::NotRemoved(why) => lines.push(format!(
            "Claude Code's model calls: couldn't take Guard Local's ANTHROPIC_BASE_URL out: {why}"
        )),
        model_path::Change::Busy => lines.push(format!(
            "Claude Code's model calls: left {file} as it is for now: {}",
            crate::lock::RUNNING
        )),
        model_path::Change::None | model_path::Change::Added | model_path::Change::NotAdded(_) => {}
    }
    match applied.traces {
        model_path::Change::Removed => lines.push(format!(
            "Claude Code's traces: took Guard Local's trace variables out of {file}, left by an earlier run"
        )),
        model_path::Change::NotRemoved(why) => lines.push(format!(
            "Claude Code's traces: couldn't take Guard Local's trace variables out: {why}"
        )),
        // The model calls' line says it when both wait.
        model_path::Change::Busy if !model_calls_busy => lines.push(format!(
            "Claude Code's traces: left {file} as it is for now: {}",
            crate::lock::RUNNING
        )),
        _ => {}
    }
    lines
}

/// When `run` couldn't start the supervisor: says so in the log and to `status`, in place of what an earlier run said,
/// and takes Guard Local's base URL out of Claude Code's settings, in case a killed run left it there.
pub fn supervisor_failed(paths: &Paths, error: &io::Error) {
    let reason = format!("couldn't start its supervisor: {error}");
    eprintln!("guard-local: SafeAgents won't run: {reason}");
    let health = Health::NotRunning { reason };
    log_health(&Layout::new(paths), &health);
    apply_path(
        &mut model_path::Applier::new(paths, TraceWiring::default()),
        &health,
    );
}

/// Puts Claude Code's model calls through SafeAgents, or takes them out, to match `health` and the rest of
/// `model_path`'s inputs; logs a change, a new reason, or a new problem with the file, once.
fn apply_path(applier: &mut model_path::Applier, health: &Health) {
    for line in applier.apply(health) {
        eprintln!("guard-local: {line}");
    }
}

/// Why a step of the supervisor didn't finish.
#[derive(Debug, PartialEq, Eq)]
pub enum Halt {
    /// `run` is stopping.
    Stopped,
    /// It failed, and why.
    Failed(String),
}

/// The reason when `uv` is missing, as `status`, the supervisor and the install step say it.
fn uv_not_found() -> String {
    format!("uv not found: {UV_HINT}")
}

/// Whether an install at `SAFEAGENTS_PIN` finished and was checked (its complete mark), so SafeAgents can run without
/// `uv`. Unlike `ensure_installed`, it doesn't also read the installed files' pin: a mismatch there fails at install.
pub fn complete_at_pin(layout: &Layout) -> bool {
    complete_pin(layout).as_deref() == Some(SAFEAGENTS_PIN)
}

/// Installs SafeAgents at `pin` when no complete install of it is there: `Ok(true)` when it ran uv. The install is
/// marked complete only once uv has finished and the pin is checked, so a report never hashes a half-written one.
/// Only an install needs `uv`: with none, a complete install at `pin` is used, and one that's needed isn't started.
pub fn ensure_installed(
    uv: Option<&Path>,
    layout: &Layout,
    pin: &str,
    stop: &Stop,
) -> Result<bool, Halt> {
    if complete_pin(layout).as_deref() == Some(pin) && installed_pin(layout).as_deref() == Some(pin)
    {
        return Ok(false);
    }
    let Some(uv) = uv else {
        return Err(Halt::Failed(uv_not_found()));
    };
    let failed = |what: &str, error: io::Error| Halt::Failed(format!("couldn't {what}: {error}"));
    make_dir(layout).map_err(|error| failed(&format!("make {}", layout.dir.display()), error))?;
    match std::fs::remove_file(layout.installed_mark()) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => {
            let mark = layout.installed_mark();
            return Err(failed(&format!("remove {}", mark.display()), error));
        }
        _ => {}
    }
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
        Some(installed) if installed == pin => {
            let mark = layout.installed_mark();
            mark_installed(layout, pin)
                .map_err(|error| failed(&format!("write {}", mark.display()), error))?;
            Ok(true)
        }
        installed => Err(Halt::Failed(format!(
            "`uv tool install` finished, but SafeAgents isn't installed at {pin} (found {})",
            installed.as_deref().unwrap_or("none")
        ))),
    }
}

/// The sha256 of the installed SafeAgents' manifest; `None` unless an install at `SAFEAGENTS_PIN` is complete, both
/// before and after hashing it, so a hash taken while uv writes the files is never sent.
pub fn installed_hash(layout: &Layout) -> Option<io::Result<String>> {
    if !complete_at_pin(layout) {
        return None;
    }
    let hash = manifest_hash(&layout.site_packages()?);
    complete_at_pin(layout).then_some(hash)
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
    make_dir(layout)?;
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
/// supervisor last said. Only installing needs uv, so a missing one is named only when nothing is installed: an
/// installed SafeAgents that runs says so, and one that doesn't says why.
pub fn status_line(paths: &Paths, config: Option<&Config>, service_running: bool) -> String {
    let Some(config) = config else {
        return "not running: not set up".to_owned();
    };
    let layout = Layout::new(paths);
    let health = if service_running {
        read_health(&layout)
    } else {
        None
    };
    let has_uv = config.uv.as_deref().is_some_and(usable_uv);
    let installed = complete_pin(&layout).is_some();
    match health {
        Some(Health::Running) => format!("running on {} (flag)", listen_address()),
        _ if !has_uv && !installed => uv_not_found(),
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
    wait_or_stop_doing(child, stop, |_| {})
}

/// What `wait_or_stop_doing` is about to do when it calls back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Next {
    /// Look at whether the child has exited.
    Look,
    /// Stop the child, as `run` is stopping.
    Stop,
}

/// `wait_or_stop`, calling `before` ahead of each look at the child, and ahead of stopping it.
fn wait_or_stop_doing(
    child: &mut Child,
    stop: &Stop,
    mut before: impl FnMut(Next),
) -> Result<ExitStatus, Halt> {
    loop {
        before(Next::Look);
        if let Some(status) = exited(child)? {
            return Ok(status);
        }
        if stop.wait(POLL) {
            before(Next::Stop);
            terminate(child);
            return Err(Halt::Stopped);
        }
    }
}

/// The child's exit status once it has exited, never waiting. An error asking is a failure, not a wait: it means the
/// child was reaped elsewhere (ECHILD), so its pid may already be another process's and isn't killed.
fn exited(child: &mut Child) -> Result<Option<ExitStatus>, Halt> {
    child.try_wait().map_err(|error| {
        Halt::Failed(format!(
            "couldn't tell whether pid {} still runs: {error}",
            child.id()
        ))
    })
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
    /// Starts the supervisor. With no `uv` it runs SafeAgents from a complete install at the pin; with no `uv` and none there, it says
    /// so in the log and in the health file, and starts nothing. A `uv` that fails `usable_uv` counts as none. `wiring`
    /// is the Langfuse round's, which says whether Claude Code's traces have somewhere to go.
    pub fn start(
        paths: &Paths,
        uv: Option<PathBuf>,
        upstream: String,
        wiring: TraceWiring,
    ) -> io::Result<Supervisor> {
        let uv = uv.filter(|uv| usable_uv(uv));
        let layout = Layout::new(paths);
        let mut applier = model_path::Applier::new(paths, wiring);
        let (sender, stop) = Stop::channel();
        if uv.is_none() && !complete_at_pin(&layout) {
            let reason = uv_not_found();
            eprintln!("guard-local: SafeAgents won't run: {reason}");
            let health = Health::NotRunning { reason };
            log_health(&layout, &health);
            apply_path(&mut applier, &health);
            return Ok(Supervisor {
                stop: sender,
                thread: None,
            });
        }
        let thread = std::thread::Builder::new()
            .name("safeagents".to_owned())
            .spawn(move || supervise(&layout, uv.as_deref(), &upstream, &stop, &mut applier))?;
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
/// `run` stops; then SafeAgents (or uv) is stopped too. With no `uv`, an install found gone fails like any other.
/// Claude Code's model calls go through SafeAgents only while it answers: Guard Local's base URL is taken out at each
/// start (a killed run may have left it), when SafeAgents exits or fails to start, and when `run` stops.
fn supervise(
    layout: &Layout,
    uv: Option<&Path>,
    upstream: &str,
    stop: &Stop,
    applier: &mut model_path::Applier,
) {
    let mut backoff = Backoff::new();
    loop {
        log_health(layout, &Health::Starting);
        apply_path(applier, &Health::Starting);
        let why = match ensure_installed(uv, layout, SAFEAGENTS_PIN, stop) {
            Err(Halt::Stopped) => break,
            Err(Halt::Failed(why)) => format!("couldn't install it: {why}"),
            Ok(_) => {
                let started = Instant::now();
                let ran = run_once(layout, upstream, listen_address(), stop, applier);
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
        let health = Health::NotRunning { reason };
        log_health(layout, &health);
        apply_path(applier, &health);
        if stop.wait(wait) {
            break;
        }
    }
    let health = stopped();
    log_health(layout, &health);
    apply_path(applier, &health);
}

/// SafeAgents' health once `run` stops it.
fn stopped() -> Health {
    Health::NotRunning {
        reason: "stopped with Guard Local".to_owned(),
    }
}

/// Starts SafeAgents, says it's running once `address` answers while it still runs, and waits for it to exit. A port
/// something else already answers on isn't ours: SafeAgents isn't started, and the reason says so. Guard Local's base
/// URL goes in only once our own child answers, and its inputs are read again every `RECHECK` while it runs, the port
/// among them: while it stops answering, the value goes out, and back in once it answers again. A stop takes it out
/// before SafeAgents gets its signal, so no new session starts against a port about to close.
fn run_once(
    layout: &Layout,
    upstream: &str,
    address: SocketAddr,
    stop: &Stop,
    applier: &mut model_path::Applier,
) -> Result<ExitStatus, Halt> {
    if TcpStream::connect_timeout(&address, POLL).is_ok() {
        return Err(Halt::Failed(format!(
            "{address} is already in use by another program"
        )));
    }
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
        if let Some(status) = exited(&mut child)? {
            return Ok(status);
        }
        if TcpStream::connect_timeout(&address, POLL).is_ok() {
            // Ours only while it still runs: one that failed to bind has exited, or soon will.
            if let Some(status) = exited(&mut child)? {
                return Ok(status);
            }
            eprintln!("guard-local: SafeAgents answers on {address}");
            log_health(layout, &Health::Running);
            break;
        }
        if stop.wait(POLL) {
            apply_path(applier, &stopped());
            terminate(&mut child);
            return Err(Halt::Stopped);
        }
    }
    let mut recheck = Instant::now();
    let mut answering = true;
    wait_or_stop_doing(&mut child, stop, |next| match next {
        Next::Stop => apply_path(applier, &stopped()),
        Next::Look if Instant::now() >= recheck => {
            let answers = TcpStream::connect_timeout(&address, POLL).is_ok();
            let health = if answers {
                Health::Running
            } else {
                Health::NotRunning {
                    reason: format!("it runs but doesn't answer on {address}"),
                }
            };
            if answers != answering {
                answering = answers;
                match &health {
                    Health::Running => {
                        eprintln!("guard-local: SafeAgents answers on {address} again")
                    }
                    _ => eprintln!("guard-local: SafeAgents runs but doesn't answer on {address}"),
                }
                log_health(layout, &health);
            }
            apply_path(applier, &health);
            recheck = Instant::now() + RECHECK;
        }
        Next::Look => {}
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::executable;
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

    #[test]
    fn safeagents_listens_on_its_own_port_not_its_default() {
        assert_ne!(SAFEAGENTS_PORT, 8787);
    }

    #[test]
    fn guard_locals_base_url_counts_in_any_spelling_of_the_same_url_and_no_other() {
        // #985: Claude Code reads these as the same URL, so a trailing `/` or the scheme's case is still Guard Local's.
        // `localhost` isn't: SafeAgents listens on 127.0.0.1 only, and `localhost` may resolve to ::1.
        for (value, ours) in [
            ("http://127.0.0.1:8899", true),
            ("http://127.0.0.1:8899/", true),
            ("HTTP://127.0.0.1:8899/", true),
            ("http://localhost:8899", false),
            ("https://127.0.0.1:8899", false),
            ("http://127.0.0.1:8898", false),
            ("http://127.0.0.1:8899/v1", false),
            ("http://u:p@127.0.0.1:8899", false),
            ("http://127.0.0.1:8899/?a=1", false),
            ("", false),
            ("junk", false),
        ] {
            assert_eq!(is_base_url(value), ours, "{value:?}");
        }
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
                "--python",
                "3.14.8",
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
        let env = |wanted: &str| {
            command
                .get_envs()
                .find(|(name, _)| *name == wanted)
                .and_then(|(_, value)| value)
        };
        // Its own Python, under the folder too: a system Python an OS upgrade replaces would break the install.
        assert_eq!(
            env("UV_PYTHON_PREFERENCE"),
            Some(OsStr::new("only-managed"))
        );
        // No uv.toml or pyproject.toml of the user's changes what's installed, or its hash.
        assert_eq!(env("UV_NO_CONFIG"), Some(OsStr::new("1")));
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
                 site=\"$UV_TOOL_DIR/safeagents/lib/python3.12/site-packages\"\n\
                 dir=\"$site/safeagents-0.0.1.dist-info\"\n\
                 mkdir -p \"$dir\" \"$site/safeagents\"\n\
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
            ensure_installed(Some(&uv), &layout, SAFEAGENTS_PIN, &stop),
            Ok(true)
        );
        let calls = uv_calls(dir.path());
        assert_eq!(calls.len(), 1, "{calls:?}");
        assert_eq!(
            calls[0],
            format!(
                "tool install --force --python {SAFEAGENTS_PYTHON} --constraints {} \
                 git+{SAFEAGENTS_REPO}@{SAFEAGENTS_PIN}",
                layout.constraints().display()
            )
        );
        assert_eq!(
            std::fs::read_to_string(layout.constraints()).unwrap(),
            CONSTRAINTS
        );
        assert_eq!(installed_pin(&layout).as_deref(), Some(SAFEAGENTS_PIN));
        assert_eq!(complete_pin(&layout).as_deref(), Some(SAFEAGENTS_PIN));

        assert_eq!(
            ensure_installed(Some(&uv), &layout, SAFEAGENTS_PIN, &stop),
            Ok(false)
        );
        assert_eq!(uv_calls(dir.path()).len(), 1);

        assert_eq!(
            ensure_installed(Some(&uv), &layout, OTHER_PIN, &stop),
            Ok(true)
        );
        let calls = uv_calls(dir.path());
        assert_eq!(calls.len(), 2, "{calls:?}");
        assert!(calls[1].ends_with(&format!("@{OTHER_PIN}")), "{calls:?}");
        assert_eq!(installed_pin(&layout).as_deref(), Some(OTHER_PIN));
    }

    #[test]
    fn with_no_uv_an_install_needed_starts_nothing_and_says_uv_not_found() {
        // Nothing complete, or a complete install of another pin: each needs uv, and there's none to run.
        for mark in [None, Some(OTHER_PIN)] {
            let dir = tempfile::tempdir().unwrap();
            let layout = Layout::new(&paths(dir.path()));
            if let Some(pin) = mark {
                mark_installed(&layout, pin).unwrap();
            }
            let (_keep, stop) = Stop::channel();
            let Err(Halt::Failed(why)) = ensure_installed(None, &layout, SAFEAGENTS_PIN, &stop)
            else {
                panic!("expected a failure");
            };
            assert!(why.contains(&format!("uv not found: {UV_HINT}")), "{why}");
            // No install began: the mark is as it was, and no constraints were written for uv.
            assert_eq!(complete_pin(&layout).as_deref(), mark);
            assert!(!layout.constraints().exists());
        }
    }

    #[test]
    fn with_no_uv_a_complete_install_at_the_pin_needs_nothing_installed() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(&paths(dir.path()));
        let (_keep, stop) = Stop::channel();
        ensure_installed(Some(&fake_uv(dir.path())), &layout, SAFEAGENTS_PIN, &stop).unwrap();
        assert_eq!(
            ensure_installed(None, &layout, SAFEAGENTS_PIN, &stop),
            Ok(false)
        );
    }

    #[test]
    fn an_install_uv_fails_is_an_error_saying_so() {
        let dir = tempfile::tempdir().unwrap();
        let uv = dir.path().join("fake/uv");
        executable(&uv, "#!/bin/sh\necho 'no network' >&2\nexit 2\n");
        let layout = Layout::new(&paths(dir.path()));
        let (_keep, stop) = Stop::channel();
        let Err(Halt::Failed(why)) = ensure_installed(Some(&uv), &layout, SAFEAGENTS_PIN, &stop)
        else {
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
        let Err(Halt::Failed(why)) = ensure_installed(Some(&uv), &layout, SAFEAGENTS_PIN, &stop)
        else {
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
        let Err(Halt::Failed(why)) = ensure_installed(Some(&uv), &layout, SAFEAGENTS_PIN, &stop)
        else {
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
            ensure_installed(Some(&uv), &layout, SAFEAGENTS_PIN, &stop),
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
        mark_installed(&layout, SAFEAGENTS_PIN).unwrap();
        assert_eq!(
            installed_hash(&layout).unwrap().unwrap(),
            manifest_hash(&site).unwrap()
        );
    }

    /// The fixture's tool, where uv puts it under `layout`.
    fn installed_fixture(dir: &Path, layout: &Layout) -> PathBuf {
        fixture(dir);
        std::fs::create_dir_all(layout.tool_dir()).unwrap();
        std::fs::rename(dir.join("tool"), layout.tool_dir().join("safeagents")).unwrap();
        layout.site_packages().unwrap()
    }

    #[test]
    fn no_hash_is_sent_until_an_install_at_the_pin_is_complete() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(&paths(dir.path()));
        installed_fixture(dir.path(), &layout);
        // Files there, but uv may still be writing them, or stopped partway.
        assert!(installed_hash(&layout).is_none());
        mark_installed(&layout, OTHER_PIN).unwrap();
        assert!(installed_hash(&layout).is_none());
        mark_installed(&layout, SAFEAGENTS_PIN).unwrap();
        assert!(installed_hash(&layout).is_some());
    }

    #[test]
    fn an_install_under_way_or_failed_takes_the_complete_mark_away() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(&paths(dir.path()));
        installed_fixture(dir.path(), &layout);
        mark_installed(&layout, SAFEAGENTS_PIN).unwrap();
        let uv = dir.path().join("fake/uv");
        // The mark is gone before uv starts writing: the failing uv sees none.
        executable(
            &uv,
            &format!(
                "#!/bin/sh\ntest -e '{}' && echo marked > '{}'\nexit 2\n",
                layout.dir.join("installed-pin").display(),
                dir.path().join("seen").display()
            ),
        );
        let (_keep, stop) = Stop::channel();
        assert!(ensure_installed(Some(&uv), &layout, OTHER_PIN, &stop).is_err());
        assert!(
            !dir.path().join("seen").exists(),
            "uv ran with the mark there"
        );
        assert_eq!(complete_pin(&layout), None);
        assert!(installed_hash(&layout).is_none());
    }

    #[test]
    fn site_packages_and_the_pin_come_from_the_one_python_folder_holding_safeagents() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(&paths(dir.path()));
        let lib = layout.tool_dir().join("safeagents/lib");
        let install = |python: &str, pin: &str| {
            let site = lib.join(python).join("site-packages");
            let dist_info = site.join("safeagents-0.0.1.dist-info");
            std::fs::create_dir_all(site.join("safeagents")).unwrap();
            std::fs::create_dir_all(&dist_info).unwrap();
            std::fs::write(
                dist_info.join("direct_url.json"),
                format!(r#"{{"vcs_info":{{"commit_id":"{pin}"}}}}"#),
            )
            .unwrap();
            site
        };
        // A Python folder without SafeAgents in it doesn't count.
        std::fs::create_dir_all(lib.join("python3.9/site-packages")).unwrap();
        let site = install("python3.14", SAFEAGENTS_PIN);
        assert_eq!(layout.site_packages(), Some(site));
        assert_eq!(installed_pin(&layout).as_deref(), Some(SAFEAGENTS_PIN));
        // Two holding SafeAgents: neither is taken, so nothing reads as installed and it's installed again.
        install("python3.12", OTHER_PIN);
        assert_eq!(layout.site_packages(), None);
        assert_eq!(installed_pin(&layout), None);
    }

    #[test]
    fn the_safeagents_folder_is_only_the_user_s() {
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(&paths(dir.path()));
        let (_keep, stop) = Stop::channel();
        ensure_installed(Some(&fake_uv(dir.path())), &layout, SAFEAGENTS_PIN, &stop).unwrap();
        assert_eq!(mode(&layout.dir), 0o700);

        // One made before, open to others, is closed by the first health the supervisor writes.
        let other = tempfile::tempdir().unwrap();
        let layout = Layout::new(&paths(other.path()));
        std::fs::create_dir_all(&layout.dir).unwrap();
        std::fs::set_permissions(&layout.dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        write_health(&layout, &Health::Starting).unwrap();
        assert_eq!(mode(&layout.dir), 0o700);
    }

    #[test]
    fn a_port_another_program_holds_is_not_running_and_safeagents_is_not_started() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(&paths(dir.path()));
        let started = dir.path().join("started");
        executable(
            &layout.executable(),
            &format!("#!/bin/sh\ntouch '{}'\nexec sleep 30\n", started.display()),
        );
        let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let (_keep, stop) = Stop::channel();
        let ran = run_once(
            &layout,
            SAFEAGENTS_UPSTREAM,
            held.local_addr().unwrap(),
            &stop,
            &mut model_path::Applier::new(&paths(dir.path()), TraceWiring::default()),
        );
        let Err(Halt::Failed(why)) = ran else {
            panic!("expected a failure, got {ran:?}");
        };
        assert!(why.contains("in use"), "{why}");
        assert!(!started.exists(), "SafeAgents was started anyway");
        assert_ne!(read_health(&layout), Some(Health::Running));
    }

    /// A linked laptop with this user settings file.
    fn linked_with_settings(root: &Path, settings: &str) -> Paths {
        let paths = paths(root);
        crate::device_file::LinkedDevice {
            device_id: "dev_1".to_owned(),
            kind: crate::device_api::DeviceKind::Company,
            team: "org_test".to_owned(),
            shell_base_url: None,
            claude_config_dir: None,
            shell_telemetry: Some(Vec::new()),
        }
        .save(&paths)
        .unwrap();
        std::fs::create_dir_all(paths.claude_dir()).unwrap();
        std::fs::write(paths.claude_settings(), settings).unwrap();
        paths
    }

    #[test]
    fn a_port_another_program_holds_never_gets_guard_locals_base_url_in_the_settings() {
        let dir = tempfile::tempdir().unwrap();
        let settings = "{\n  \"theme\": \"dark\",\n  \"env\": {\n    \"OTHER\": \"1\"\n  }\n}\n";
        let paths = linked_with_settings(dir.path(), settings);
        let layout = Layout::new(&paths);
        executable(&layout.executable(), "#!/bin/sh\nexec sleep 30\n");
        let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let (_keep, stop) = Stop::channel();
        let mut applier = model_path::Applier::new(&paths, TraceWiring::default());
        let ran = run_once(
            &layout,
            SAFEAGENTS_UPSTREAM,
            held.local_addr().unwrap(),
            &stop,
            &mut applier,
        );
        let Err(Halt::Failed(reason)) = ran else {
            panic!("expected a failure, got {ran:?}");
        };
        // What supervise does next with that failure.
        apply_path(&mut applier, &Health::NotRunning { reason });
        assert_eq!(
            std::fs::read_to_string(paths.claude_settings()).unwrap(),
            settings
        );
    }

    /// A SafeAgents stand-in that runs until SIGTERM, copying the user settings file to `seen` as it gets the signal.
    /// It doesn't listen: the test answers on its address for it, or stops answering, with its own listener.
    fn stand_in(paths: &Paths, started: &Path, seen: &Path) {
        executable(
            &Layout::new(paths).executable(),
            &format!(
                "#!/bin/sh\ntrap 'cp \"{}\" \"{}\"; exit 0' TERM\ntouch \"{}\"\nwhile :; do sleep 0.1; done\n",
                paths.claude_settings().display(),
                seen.display(),
                started.display()
            ),
        );
    }

    /// A loopback address nothing answers on until the test binds it.
    fn free_address() -> SocketAddr {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
    }

    fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !done() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    type Run = JoinHandle<Result<ExitStatus, Halt>>;

    /// Waits, as `wait_for` does, for the stand-in's `started` file, and hands `run` back. When `run_once` ends first,
    /// it fails at once with `run_once`'s result, so the failure names its own cause rather than timing out (#979).
    fn wait_for_the_stand_in(started: &Path, run: Run) -> Run {
        wait_for("the stand-in to start", || {
            started.exists() || run.is_finished()
        });
        if !started.exists() {
            match run.join() {
                Ok(ran) => panic!("run_once ended before the stand-in started: {ran:?}"),
                Err(panic) => panic!(
                    "run_once panicked before the stand-in started: {}",
                    crate::test_support::panic_message(&*panic)
                ),
            }
        }
        run
    }

    #[test]
    fn a_run_that_ends_before_the_stand_in_starts_fails_the_wait_at_once_with_its_result() {
        let dir = tempfile::tempdir().unwrap();
        let paths = linked_with_settings(dir.path(), "{}\n");
        let started = dir.path().join("started");
        stand_in(&paths, &started, &dir.path().join("seen"));
        // run_once finds the address answering and returns before it starts the stand-in.
        let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let (_sender, run) = run_once_on_a_thread(&paths, held.local_addr().unwrap());
        let waiting = Instant::now();
        let Err(panic) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            wait_for_the_stand_in(&started, run)
        })) else {
            panic!("expected the wait to fail");
        };
        assert!(
            waiting.elapsed() < Duration::from_secs(2),
            "the wait failed only after {:?}",
            waiting.elapsed()
        );
        let message = crate::test_support::panic_message(&*panic);
        assert!(message.contains("already in use"), "{message}");
    }

    /// The base URL in the default folder's settings: these laptops route no other.
    fn base_url_in(paths: &Paths) -> Result<Option<String>, String> {
        crate::claude_settings::base_url(&paths.default_claude_folder())
    }

    fn holds_ours(paths: &Paths) -> bool {
        base_url_in(paths) == Ok(Some(base_url()))
    }

    #[test]
    fn a_safeagents_that_stops_answering_has_guard_locals_base_url_out_until_it_answers_again() {
        let dir = tempfile::tempdir().unwrap();
        let paths = linked_with_settings(dir.path(), "{}\n");
        let layout = Layout::new(&paths);
        let started = dir.path().join("started");
        stand_in(&paths, &started, &dir.path().join("seen"));
        let address = free_address();
        let (sender, run) = run_once_on_a_thread(&paths, address);
        let run = wait_for_the_stand_in(&started, run);
        let answering = std::net::TcpListener::bind(address).unwrap();
        wait_for("Guard Local's base URL in", || holds_ours(&paths));

        drop(answering);
        wait_for("Guard Local's base URL out", || {
            base_url_in(&paths) == Ok(None)
        });
        let Some(Health::NotRunning { reason }) = read_health(&layout) else {
            panic!("expected not running, got {:?}", read_health(&layout));
        };
        assert!(reason.contains("doesn't answer"), "{reason}");

        let _answering = std::net::TcpListener::bind(address).unwrap();
        wait_for("Guard Local's base URL back", || holds_ours(&paths));
        assert_eq!(read_health(&layout), Some(Health::Running));
        sender.send(()).unwrap();
        assert_eq!(run.join().unwrap(), Err(Halt::Stopped));
    }

    /// `run_once` on its own thread, as `supervise` runs it. A test that fails drops the sender, which stops it.
    fn run_once_on_a_thread(paths: &Paths, address: SocketAddr) -> (Sender<()>, Run) {
        let (sender, stop) = Stop::channel();
        let layout = Layout::new(paths);
        let mut applier = model_path::Applier::new(paths, TraceWiring::default());
        let run = std::thread::spawn(move || {
            run_once(&layout, SAFEAGENTS_UPSTREAM, address, &stop, &mut applier)
        });
        (sender, run)
    }

    #[test]
    fn a_stop_takes_guard_locals_base_url_out_before_safeagents_is_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let paths = linked_with_settings(dir.path(), "{}\n");
        let started = dir.path().join("started");
        let seen = dir.path().join("seen");
        stand_in(&paths, &started, &seen);
        let address = free_address();
        let (sender, run) = run_once_on_a_thread(&paths, address);
        let run = wait_for_the_stand_in(&started, run);
        let _answering = std::net::TcpListener::bind(address).unwrap();
        wait_for("Guard Local's base URL in", || holds_ours(&paths));
        sender.send(()).unwrap();
        assert_eq!(run.join().unwrap(), Err(Halt::Stopped));
        let at_the_signal = std::fs::read_to_string(&seen).unwrap();
        assert!(
            !at_the_signal.contains(&base_url()),
            "SafeAgents got its stop while the settings still sent model calls to it: {at_the_signal}"
        );
    }

    #[test]
    fn a_run_starting_takes_out_the_base_url_a_killed_run_left_and_leaves_any_other() {
        let dir = tempfile::tempdir().unwrap();
        let ours = format!("{{\"env\":{{\"ANTHROPIC_BASE_URL\":\"{}\"}}}}", base_url());
        let paths = linked_with_settings(dir.path(), &ours);
        take_ours_out_at_start(&paths);
        assert_eq!(base_url_in(&paths), Ok(None));

        let theirs = "{\"env\":{\"ANTHROPIC_BASE_URL\":\"http://127.0.0.1:8787\"}}";
        std::fs::write(paths.claude_settings(), theirs).unwrap();
        take_ours_out_at_start(&paths);
        assert_eq!(
            std::fs::read_to_string(paths.claude_settings()).unwrap(),
            theirs
        );
    }

    #[test]
    fn a_run_starting_takes_out_the_trace_variables_a_killed_run_left_and_leaves_the_developers() {
        let dir = tempfile::tempdir().unwrap();
        let mut env = serde_json::Map::new();
        env.insert("ANTHROPIC_BASE_URL".to_owned(), base_url().into());
        env.insert("OTHER".to_owned(), "1".into());
        for (name, value) in crate::claude_settings::trace_variables() {
            env.insert(name.to_owned(), value.into());
        }
        let left = serde_json::json!({ "theme": "dark", "env": env }).to_string();
        let paths = linked_with_settings(dir.path(), &left);
        let file = paths.claude_settings();

        assert_eq!(
            taken_out_at_start(&paths),
            [
                format!(
                    "Claude Code's model calls: took Guard Local's ANTHROPIC_BASE_URL out of {}, left by an earlier run",
                    file.display()
                ),
                format!(
                    "Claude Code's traces: took Guard Local's trace variables out of {}, left by an earlier run",
                    file.display()
                ),
            ]
        );
        let now: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(
            now,
            serde_json::json!({ "theme": "dark", "env": { "OTHER": "1" } })
        );
        assert!(taken_out_at_start(&paths).is_empty(), "a second start");
    }

    #[test]
    fn a_run_that_stops_or_fails_to_start_its_supervisor_takes_guard_locals_base_url_out() {
        let dir = tempfile::tempdir().unwrap();
        let ours = format!("{{\"env\":{{\"ANTHROPIC_BASE_URL\":\"{}\"}}}}", base_url());
        let paths = linked_with_settings(dir.path(), &ours);
        supervisor_failed(&paths, &io::Error::other("no threads left"));
        assert_eq!(base_url_in(&paths), Ok(None));

        std::fs::write(paths.claude_settings(), &ours).unwrap();
        // No uv and no install: the supervisor starts no thread, and the value still goes.
        Supervisor::start(
            &paths,
            None,
            SAFEAGENTS_UPSTREAM.to_owned(),
            TraceWiring::default(),
        )
        .unwrap()
        .stop();
        assert_eq!(base_url_in(&paths), Ok(None));
    }

    #[test]
    fn a_supervisor_given_a_relative_uv_and_no_install_starts_nothing_and_says_uv_not_found() {
        // #929: the service runs from another folder, so a relative uv counts as none.
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        let layout = Layout::new(&paths);
        let relative = crate::test_support::relative_uv::relative_uv();
        let supervisor = Supervisor::start(
            &paths,
            Some(relative.path.clone()),
            SAFEAGENTS_UPSTREAM.to_owned(),
            TraceWiring::default(),
        )
        .unwrap();
        assert_eq!(
            read_health(&layout),
            Some(Health::NotRunning {
                reason: format!("uv not found: {UV_HINT}")
            })
        );
        // No install began: no constraints were written for uv.
        assert!(!layout.constraints().exists());
        supervisor.stop();
    }

    #[test]
    fn a_child_that_can_no_longer_be_waited_for_is_a_failure_not_a_hang() {
        let mut child = Command::new("sh").args(["-c", "exit 0"]).spawn().unwrap();
        let pid = libc::pid_t::try_from(child.id()).unwrap();
        // Reaped behind std's back, as a stray waitpid would: asking for its status now fails.
        // SAFETY: waitpid on our own child's pid, with a valid pointer for its status.
        let mut status = 0;
        assert_eq!(unsafe { libc::waitpid(pid, &mut status, 0) }, pid);
        let (_keep, stop) = Stop::channel();
        let started = Instant::now();
        assert!(matches!(
            wait_or_stop(&mut child, &stop),
            Err(Halt::Failed(_))
        ));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_supervisor_that_could_not_start_says_so_in_status() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        write_health(&Layout::new(&paths), &Health::Running).unwrap();
        supervisor_failed(&paths, &io::Error::other("no threads left"));
        let uv = dir.path().join("bin/uv");
        executable(&uv, "#!/bin/sh\n");
        assert_eq!(
            status_line(&paths, Some(&config(Some(uv))), true),
            "not running: couldn't start its supervisor: no threads left"
        );
    }

    #[test]
    fn a_missing_uv_never_hides_why_an_installed_safeagents_is_not_running() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        let layout = Layout::new(&paths);
        mark_installed(&layout, SAFEAGENTS_PIN).unwrap();
        let reason = "it exited (exit status: 1); trying again in 2s";
        write_health(
            &layout,
            &Health::NotRunning {
                reason: reason.to_owned(),
            },
        )
        .unwrap();
        let gone = config(Some(dir.path().join("gone/uv")));
        assert_eq!(
            status_line(&paths, Some(&gone), true),
            format!("not running: {reason}")
        );
        assert_eq!(
            status_line(&paths, Some(&gone), false),
            "not running: the service isn't running"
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
        // Executable from this folder, but the service runs from another (#929).
        let relative = crate::test_support::relative_uv::relative_uv();
        for running in [false, true] {
            assert_eq!(status_line(&paths, Some(&config(None)), running), expected);
            let gone = Some(dir.path().join("gone/uv"));
            assert_eq!(status_line(&paths, Some(&config(gone)), running), expected);
            let relative = Some(relative.path.clone());
            assert_eq!(
                status_line(&paths, Some(&config(relative)), running),
                expected
            );
        }
    }

    #[test]
    fn a_usable_uv_is_an_absolute_path_to_an_executable_file() {
        let dir = tempfile::tempdir().unwrap();
        let uv = dir.path().join("bin/uv");
        executable(&uv, "#!/bin/sh\n");
        assert!(usable_uv(&uv));

        let relative = crate::test_support::relative_uv::relative_uv();
        let not_executable = dir.path().join("plain/uv");
        std::fs::create_dir_all(not_executable.parent().unwrap()).unwrap();
        std::fs::write(&not_executable, "#!/bin/sh\n").unwrap();
        for unusable in [
            PathBuf::new(),
            PathBuf::from("uv"),
            relative.path.clone(),
            dir.path().join("gone/uv"),
            not_executable,
            dir.path().join("bin"),
        ] {
            assert!(!usable_uv(&unusable), "{}", unusable.display());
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
