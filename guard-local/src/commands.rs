//! `service install`, `service uninstall` and `status`, against a `ServiceManager`, so the fake can stand in.

use std::ffi::OsStr;
use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use crate::claude_settings;
use crate::config::{self, Config};
use crate::device_api::{DeviceApiError, DeviceBody, DeviceKind};
use crate::device_client::{DeviceApi, RequestError};
use crate::device_file::{
    LinkedDevice, kind_name, routed_claude_folder, routed_claude_folder_from,
};
use crate::lock::{InstallLock, LockError};
use crate::login;
use crate::model_path;
use crate::origin::{Origin, parse_origin};
use crate::paths::{ClaudeFolder, Paths, other_claude_folders};
use crate::reporter::DEVICE_PATH;
use crate::safeagents;
use crate::service::{ServiceManager, ServiceState};
use crate::token_store::{TokenStore, delete_any_by_hand, delete_by_hand};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// What `status` prints when there's no config.
pub const NOT_SET_UP: &str = "not set up: run the install command from Warden";

/// How long `status` waits for Warden to say which kind of Device this laptop is.
pub const STATUS_WAIT: Duration = Duration::from_secs(5);

/// A command that stopped: the message for stderr, and the exit code.
#[derive(Debug, PartialEq, Eq)]
pub struct Failure {
    pub code: i32,
    pub message: String,
}

impl Failure {
    /// A failure that exits 1.
    pub fn new(message: impl Into<String>) -> Failure {
        Failure {
            code: 1,
            message: message.into(),
        }
    }

    /// The same failure, exiting with `code` instead.
    pub fn with_code(self, code: i32) -> Failure {
        Failure { code, ..self }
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

/// Checks every precondition before it writes anything: not root, an `http(s)` origin, no other Warden on a linked
/// laptop, a manager that answers.
/// Then, holding the install lock (refusing while another install or uninstall holds it, after a moment's wait while a
/// login or the service writes Claude Code's settings under it: `InstallLock::take`), it writes the
/// config and the unit and (re)starts the service; run again, it replaces both. When the service doesn't start, it puts
/// back what this run changed, so a failed install leaves no half install.
pub fn install(
    paths: &Paths,
    manager: &dyn ServiceManager,
    warden_url: &str,
    exe: &Path,
    as_root: bool,
    search_path: Option<&OsStr>,
    out: &mut dyn Write,
) -> Result<(), Failure> {
    if as_root {
        return Err(Failure::new(
            "guard-local service install runs as your own user, not as root: run it again without sudo. \
             (The managed install for every user on this laptop comes in a later release.)",
        ));
    }
    let warden_url = parse_origin(warden_url).map_err(|error| Failure::new(error.to_string()))?;
    refuse_a_new_warden_while_linked(paths, &warden_url)?;
    manager.probe(paths).map_err(Failure::new)?;
    let mut lock = InstallLock::take(paths).map_err(|error| Failure::new(error.to_string()))?;

    let config = Config {
        warden_url,
        uv: safeagents::find_uv(paths, search_path).or_else(|| recorded_uv(paths)),
    };
    let unit = manager.unit_path(paths);
    let mut before = Before::default();
    let was_installed = unit.exists();
    let started = write_install(paths, manager, &config, exe, &mut before)
        .and_then(|()| manager.activate(paths).map_err(Failure::new));
    if let Err(failure) = started {
        // Best effort: the failure above is what the person needs to see.
        if !was_installed {
            let _ = manager.deactivate(paths);
        }
        before.put_back();
        let _ = manager.forget(paths);
        if was_installed {
            let _ = manager.activate(paths);
        }
        return Err(Failure::new(format!(
            "{} Guard Local put back the files this install changed; if a service is still left, \
             `guard-local service uninstall` removes it.",
            failure.message
        )));
    }
    lock.keep_folders();

    // A broken pipe on stdout doesn't undo an install that worked.
    let _ = writeln!(
        out,
        "Guard Local is running as your user service, for Warden at {}. `guard-local status` shows it.",
        config.warden_url
    );
    // Only installing SafeAgents needs uv: with an install at the pin, SafeAgents runs without one.
    if config.uv.is_none() && !safeagents::complete_at_pin(&safeagents::Layout::new(paths)) {
        let _ = writeln!(out, "{}", safeagents::NO_UV_LINE);
    }
    Ok(())
}

/// The `uv` the existing config recorded, while the service can still run it (`safeagents::usable_uv`): a re-install
/// from a shell that finds none keeps it, so a later pin change can still be installed.
fn recorded_uv(paths: &Paths) -> Option<PathBuf> {
    let uv = config::load(paths).ok()??.uv?;
    safeagents::usable_uv(&uv).then_some(uv)
}

/// A linked laptop's token is the keyring entry of the Warden it linked to: a config naming another Warden would
/// leave that token where neither `status` nor `uninstall` finds it. So a new Warden URL waits for an unlink.
fn refuse_a_new_warden_while_linked(paths: &Paths, warden_url: &Origin) -> Result<(), Failure> {
    let Ok(Some(config)) = config::load(paths) else {
        return Ok(());
    };
    if config.warden_url == *warden_url || !paths.device_file().exists() {
        return Ok(());
    }
    Err(Failure::new(format!(
        "this laptop is linked to Warden at {}: `guard-local service uninstall` unlinks it (and deletes its \
         Device token), then install with {warden_url} and run `guard-local login` again.",
        config.warden_url
    )))
}

/// Writes the config, the state folder and the unit, noting in `before` what was there.
fn write_install(
    paths: &Paths,
    manager: &dyn ServiceManager,
    config: &Config,
    exe: &Path,
    before: &mut Before,
) -> Result<(), Failure> {
    let unit = manager.unit_path(paths);
    before.make_dir(&paths.config_dir())?;
    before.make_dir(&paths.state_dir())?;
    if let Some(parent) = unit.parent() {
        before.make_dir(parent)?;
    }
    before.keep(&paths.config_file())?;
    before.keep(&unit)?;
    config::save(paths, config)
        .map_err(|error| io_failure("write", &paths.config_file(), error))?;
    std::fs::write(&unit, manager.unit_text(exe, paths))
        .map_err(|error| io_failure("write", &unit, error))
}

/// What one install run found before it wrote, so a failed start can put it back.
#[derive(Default)]
struct Before {
    /// The folders this run made, outermost first.
    made: Vec<PathBuf>,
    /// Each file this run writes, with what it held before (`None`: it wasn't there).
    files: Vec<(PathBuf, Option<Vec<u8>>)>,
}

impl Before {
    /// Makes `dir` and its missing parents, noting each one it made.
    fn make_dir(&mut self, dir: &Path) -> Result<(), Failure> {
        let missing: Vec<PathBuf> = dir
            .ancestors()
            .take_while(|path| !path.exists())
            .map(Path::to_path_buf)
            .collect();
        std::fs::create_dir_all(dir).map_err(|error| io_failure("make", dir, error))?;
        self.made.extend(missing.into_iter().rev());
        Ok(())
    }

    /// Notes what `file` holds, before this run writes it.
    fn keep(&mut self, file: &Path) -> Result<(), Failure> {
        let old = match std::fs::read(file) {
            Ok(bytes) => Some(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(io_failure("read", file, error)),
        };
        self.files.push((file.to_path_buf(), old));
        Ok(())
    }

    /// Puts back each file as it was, then removes the folders this run made, innermost first.
    fn put_back(self) {
        for (file, old) in self.files {
            let _ = match old {
                Some(bytes) => std::fs::write(&file, bytes),
                None => std::fs::remove_file(&file),
            };
        }
        for dir in self.made.iter().rev() {
            let _ = std::fs::remove_dir(dir);
        }
    }
}

/// Holding the install lock (refusing as `install` does: `InstallLock::take`), stops and disables the
/// service, deletes the Device token from the keyring, then removes the unit, the config and the state. The binary
/// stays. When the manager doesn't answer, it still removes the files, and says the service may still be running;
/// when the keyring doesn't answer, it says the token may still be there, and how to delete it. A lock it can't take
/// at all (a state folder it can't make, no `flock`) doesn't stop it: removing Guard Local matters more than the lock.
pub fn uninstall(
    paths: &Paths,
    manager: &dyn ServiceManager,
    keyring: &dyn TokenStore,
    out: &mut dyn Write,
) -> Result<(), Failure> {
    let lock = match InstallLock::take(paths) {
        Ok(lock) => Some(lock),
        Err(LockError::AnotherRun) => return Err(Failure::new(LockError::AnotherRun.to_string())),
        Err(LockError::Failed(_)) => None,
    };
    // The settings folder login routed, read from device.json before the state folder (and device.json) goes. One it
    // can't read leaves every settings file alone, rather than maybe the wrong one, and says where to look.
    let folder = routed_claude_folder(paths);
    let in_folder = |change: fn(&ClaudeFolder) -> Result<bool, String>| match &folder {
        Ok(folder) => change(folder),
        Err(_) => Ok(false),
    };
    // First, so an uninstall that fails further on still takes it out: with the service gone, a hook left behind
    // would send events on a token the laptop no longer keeps. It may also outlast the rest (a login after an
    // uninstall, or Guard Local's folders removed by hand).
    let hook_removed = in_folder(claude_settings::remove);
    // With the hook, so it goes even when the uninstall fails further on; and again once the service has stopped.
    let base_url_removed = in_folder(claude_settings::remove_base_url);
    // The same for its trace variables: with the service gone, new sessions would export to a relay nobody runs.
    let traces_removed = in_folder(claude_settings::remove_trace_variables);
    let unit = manager.unit_path(paths);
    let leftovers = [unit.clone(), paths.config_dir()];
    let state = manager.state(paths);
    let known_to_manager = matches!(state, Ok(ServiceState::Running | ServiceState::Stopped));
    // A state folder only the lock made isn't a leftover; the lock takes it away again.
    let state_left = match &lock {
        Some(lock) => !lock.made(&paths.state_dir()),
        None => paths.state_dir().exists(),
    };
    if !known_to_manager && !state_left && !leftovers.iter().any(|path| path.exists()) {
        let removed = [hook_removed, base_url_removed, traces_removed];
        if !removed.contains(&Ok(true)) {
            let _ = writeln!(out, "Guard Local isn't installed here: nothing to remove.");
        }
        for line in settings_lines(paths, &folder, removed) {
            let _ = writeln!(out, "{line}");
        }
        return Ok(());
    }

    let stopped = state.and_then(|_| manager.deactivate(paths));
    // A supervisor re-check while the service was stopping may have put them back.
    let again =
        |first: Result<bool, String>, change: fn(&ClaudeFolder) -> Result<bool, String>| match (
            first,
            in_folder(change),
        ) {
            (Ok(first), Ok(again)) => Ok(first || again),
            (_, again) => again,
        };
    let base_url_removed = again(base_url_removed, claude_settings::remove_base_url);
    let traces_removed = again(traces_removed, claude_settings::remove_trace_variables);
    let settings = settings_lines(
        paths,
        &folder,
        [hook_removed, base_url_removed, traces_removed],
    );
    // Before the config goes, while it still names the Warden whose token to delete. Only a linked laptop (one with
    // a device.json) has a token, so a laptop that never logged in leaves the keyring alone. Best effort: a keyring
    // that doesn't answer doesn't keep the rest from going.
    let token_left = if !paths.device_file().exists() {
        None
    } else {
        match config::load(paths) {
            Ok(Some(config)) => keyring.delete(&config.warden_url).err().map(|why| {
                format!(
                    "The Device token may still be in the OS keyring ({why}): to remove it, {}.",
                    delete_by_hand(&config.warden_url)
                )
            }),
            // Linked, but which Warden's entry holds the token can't be read: say so rather than nothing.
            unreadable => {
                let why = match unreadable {
                    Err(error) => error.to_string(),
                    _ => format!("there's no config at {}", paths.config_file().display()),
                };
                Some(format!(
                    "Guard Local couldn't read which Warden this laptop is linked to ({why}), so the Device token \
                     may still be in the OS keyring: to remove it, {}.",
                    delete_any_by_hand()
                ))
            }
        }
    };
    // Each failure below still says what became of the hook and the base URL, and where the token may be: the person
    // won't see the lines further down.
    let say_what_is_left = |failure: Failure| {
        settings
            .iter()
            .chain(&token_left)
            .fold(failure, |failure, line| followed_by(failure, Some(line)))
    };
    remove_file(&unit).map_err(say_what_is_left)?;
    let forgotten = stopped.and_then(|()| manager.forget(paths));
    remove_dir(&paths.config_dir()).map_err(say_what_is_left)?;
    remove_dir(&paths.state_dir()).map_err(say_what_is_left)?;

    if let Err(error) = forgotten {
        return Err(say_what_is_left(Failure::new(format!(
            "removed Guard Local's unit, config and state, but couldn't stop the service: {error}"
        ))));
    }
    let _ = writeln!(
        out,
        "Removed Guard Local's user service, its config and its state. The binary stays; the install script's \
         uninstall removes it."
    );
    for line in settings.iter().chain(&token_left) {
        let _ = writeln!(out, "{line}");
    }
    Ok(())
}

/// What taking Guard Local's hook, its `ANTHROPIC_BASE_URL` and its trace variables out of Claude Code's settings
/// did (`removed`, in that order), a line for each that was there; those that couldn't be taken out for the same
/// reason are said once, naming each. With no routed `folder` known (`device.json` can't be read), one line says why
/// every file was left, and where to look.
fn settings_lines(
    paths: &Paths,
    folder: &Result<ClaudeFolder, String>,
    removed: [Result<bool, String>; 3],
) -> Vec<String> {
    let folder = match folder {
        Ok(folder) => folder,
        Err(why) => {
            return vec![format!(
                "Left Claude Code's settings as they are: Guard Local can't tell which settings folder login routed \
                 ({why}). Its hook, its ANTHROPIC_BASE_URL and its trace variables may still be in {}, or in \
                 settings.json in the CLAUDE_CONFIG_DIR `guard-local login` ran with: take them out of that file \
                 by hand.",
                paths.claude_settings().display()
            )];
        }
    };
    let names = ["ANTHROPIC_BASE_URL", "trace variables"];
    let mut said = [false; 3];
    let mut lines = Vec::new();
    for at in 0..removed.len() {
        if said[at] {
            continue;
        }
        if let Err(why) = &removed[at] {
            let same = std::array::from_fn(|other| removed[other].as_ref().err() == Some(why));
            if same.iter().filter(|&&same| same).count() > 1
                && let Some(ours) = login::of_ours(same)
            {
                lines.push(format!(
                    "Left Claude Code's settings as they are, so {ours} may still be there: {why}."
                ));
                said = std::array::from_fn(|other| said[other] || same[other]);
                continue;
            }
        }
        let line = match (at, &removed[at]) {
            (0, removed) => hook_line(folder, removed.clone()),
            (_, Ok(true)) => Some(format!(
                "Removed Guard Local's {} from Claude Code's settings ({}).",
                names[at - 1],
                folder.settings().display()
            )),
            (_, Ok(false)) => None,
            (_, Err(why)) => Some(format!(
                "Left Claude Code's settings as they are, so Guard Local's {} may still be there: {why}.",
                names[at - 1]
            )),
        };
        lines.extend(line);
    }
    lines
}

/// What taking Guard Local's hook out of Claude Code's settings did, in one line; nothing when there was none.
pub(crate) fn hook_line(folder: &ClaudeFolder, removed: Result<bool, String>) -> Option<String> {
    match removed {
        Ok(true) => Some(format!(
            "Removed Guard Local's hook from Claude Code's settings ({}).",
            folder.settings().display()
        )),
        Ok(false) => None,
        Err(why) => Some(format!(
            "Left Claude Code's settings as they are, so a hook of Guard Local's may still be there: {why}."
        )),
    }
}

/// `failure`, followed by a line saying what's left (the hook, the Device token), when there is one: one full stop
/// between them, whether or not the failure's message ends in one.
fn followed_by(failure: Failure, line: Option<&str>) -> Failure {
    match line {
        Some(line) => Failure {
            message: format!("{}. {line}", failure.message.trim_end_matches('.')),
            ..failure
        },
        None => failure,
    }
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
/// A manager that doesn't answer makes the service `unknown`, with why; a config it can't load makes Warden `not
/// set up`, with why. A linked laptop's kind is the one Warden holds, asked with the Device token from `tokens`,
/// the keyring and Warden together within `wait`; with no `device.json`, or one it can't read, neither is asked.
/// The token is never printed.
pub fn status(
    paths: &Paths,
    manager: &dyn ServiceManager,
    tokens: Arc<dyn TokenStore + Send + Sync>,
    api: Arc<dyn DeviceApi + Send + Sync>,
    wait: Duration,
    out: &mut dyn Write,
) -> Result<bool, Failure> {
    let config = config::load(paths);
    let warden = match &config {
        Ok(Some(config)) => config.warden_url.to_string(),
        Ok(None) => NOT_SET_UP.to_owned(),
        Err(error) => format!("not set up ({error})"),
    };
    let state = manager.state(paths);
    let service = match &state {
        Ok(state) => state.to_string(),
        Err(error) => format!("unknown ({error})"),
    };
    let safeagents = safeagents::status_line(
        paths,
        config.as_ref().ok().and_then(Option::as_ref),
        state == Ok(ServiceState::Running),
    );
    let device = LinkedDevice::load(paths);
    let claude_settings = match &device {
        Ok(Some(device)) => routed_line(&device.claude_folder(paths)),
        Ok(None) => NONE_ROUTED.to_owned(),
        Err(error) => format!("unknown ({error})"),
    };
    let other_claude_settings = others_line(
        routed_claude_folder_from(paths, &device)
            .and_then(|routed| other_claude_folders(paths, &routed)),
    );
    let model_calls = model_path::status_line(paths, state == Ok(ServiceState::Running));
    // The kind Warden holds, when it answered: the `traces:` line goes by it, as the `linked:` line does.
    let (linked, warden_kind) = match device {
        Ok(Some(device)) => {
            let held = held(&config, tokens, api, wait);
            let kind = match &held {
                Held::Kind(kind) => Some(*kind),
                _ => None,
            };
            (linked_as(device.kind, held), kind)
        }
        Ok(None) => ("no".to_owned(), None),
        Err(error) => (format!("unknown ({error})"), None),
    };
    let traces = model_path::traces_line(paths, state == Ok(ServiceState::Running), warden_kind);
    let _ = write!(
        out,
        "guard-local {VERSION}\nwarden: {warden}\nservice: {service}\nsafeagents: {safeagents}\n\
         claude settings: {claude_settings}\nother claude settings: {other_claude_settings}\n\
         model calls: {model_calls}\ntraces: {traces}\nlinked: {linked}\n"
    );
    Ok(state == Ok(ServiceState::Running))
}

/// `status`'s `other claude settings:` line: the settings folders nothing routes, compared with the routed one (the
/// default on a laptop that isn't linked), or why they aren't known. It prints only on the laptop, so the paths stay
/// there.
fn others_line(others: Result<Vec<ClaudeFolder>, String>) -> String {
    match others {
        Ok(others) if others.is_empty() => "none".to_owned(),
        Ok(others) => others
            .iter()
            .map(|folder| format!("{} (not routed)", folder.dir().display()))
            .collect::<Vec<_>>()
            .join(", "),
        Err(why) => format!("unknown ({why})"),
    }
}

/// `status`'s `claude settings:` line on a laptop that isn't linked: login routes a folder.
const NONE_ROUTED: &str = "none routed: this laptop isn't linked";

/// `status`'s `claude settings:` line for the folder login routed: where it is, and where it came from.
fn routed_line(folder: &ClaudeFolder) -> String {
    let from = if folder.from_config_dir() {
        "CLAUDE_CONFIG_DIR at login"
    } else {
        "the default"
    };
    format!("{} ({from})", folder.dir().display())
}

/// What Warden holds for this laptop's Device, as `status` asks it.
enum Held {
    Kind(DeviceKind),
    /// A 401: Warden doesn't know the token any more.
    Gone,
    /// A 403 `no_laptop_profile`: the Device's person has no Laptop profile.
    NoLaptopProfile,
    /// Warden's kind couldn't be read, and why.
    Unread(String),
}

/// How far the thread asking for `status` got.
enum Asking {
    /// The keyring answered with a token: Warden is being asked.
    Warden,
    Done(Held),
}

/// Reads the token the keyring holds for the config's Warden, then asks `GET /api/v1/device` with it, the two
/// together within `wait`. A locked Secret Service collection or a Keychain prompt waits for a person, and an install
/// over SSH runs `status` with no one there: so both run on a thread of their own, left behind when `wait` runs out.
fn held(
    config: &std::io::Result<Option<Config>>,
    tokens: Arc<dyn TokenStore + Send + Sync>,
    api: Arc<dyn DeviceApi + Send + Sync>,
    wait: Duration,
) -> Held {
    let warden = match config {
        Ok(Some(config)) => config.warden_url.clone(),
        Ok(None) => return Held::Unread("no Warden URL in the config".to_owned()),
        Err(error) => {
            return Held::Unread(format!("Guard Local couldn't read its config: {error}"));
        }
    };
    let deadline = Instant::now() + wait;
    let (tell, told) = mpsc::channel();
    let asked = warden.clone();
    std::thread::spawn(move || {
        let held = match token_for(&asked, &*tokens) {
            Ok(token) => {
                let _ = tell.send(Asking::Warden);
                ask(&asked, &token, &*api)
            }
            Err(held) => held,
        };
        let _ = tell.send(Asking::Done(held));
    });
    let mut asking_warden = false;
    loop {
        match told.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Asking::Done(held)) => return held,
            Ok(Asking::Warden) => asking_warden = true,
            Err(RecvTimeoutError::Timeout) => {
                let seconds = wait.as_secs_f64();
                return Held::Unread(if asking_warden {
                    format!("no answer from {warden}{DEVICE_PATH} within {seconds} seconds")
                } else {
                    format!(
                        "the OS keyring didn't answer within {seconds} seconds: it may be locked, or waiting for \
                         someone to allow access"
                    )
                });
            }
            Err(RecvTimeoutError::Disconnected) => {
                return Held::Unread("Guard Local stopped before it had asked".to_owned());
            }
        }
    }
}

/// The token the keyring holds for `warden`, or why there's none to send.
fn token_for(warden: &Origin, tokens: &dyn TokenStore) -> Result<String, Held> {
    match tokens.load(warden) {
        Ok(Some(token)) => Ok(token),
        Ok(None) => Err(Held::Unread(format!(
            "the OS keyring holds no Device token for {warden}"
        ))),
        Err(why) => Err(Held::Unread(format!("the OS keyring didn't answer: {why}"))),
    }
}

/// Asks `GET /api/v1/device` with `token`.
fn ask(warden: &Origin, token: &str, api: &dyn DeviceApi) -> Held {
    let reply = match api.get(warden, DEVICE_PATH, token) {
        Ok(reply) => reply,
        // The status alone says Warden doesn't know the token, whatever the rest of the answer held.
        Err(RequestError::CutOff(401, _)) => return Held::Gone,
        Err(error) => return Held::Unread(error.to_string()),
    };
    match reply.status {
        200 => match serde_json::from_slice::<DeviceBody>(&reply.body) {
            Ok(device) => Held::Kind(device.kind),
            Err(_) => Held::Unread(format!(
                "{warden}{DEVICE_PATH} answered 200 OK with a body Guard Local can't read"
            )),
        },
        401 => Held::Gone,
        403 if serde_json::from_slice::<DeviceApiError>(&reply.body)
            .is_ok_and(|error| error.code.as_deref() == Some("no_laptop_profile")) =>
        {
            Held::NoLaptopProfile
        }
        _ => Held::Unread(format!(
            "{warden}{DEVICE_PATH} answered {}",
            reply.status_line()
        )),
    }
}

/// The `linked:` line for a laptop whose `device.json` says `in_file`.
fn linked_as(in_file: DeviceKind, held: Held) -> String {
    let in_file = kind_name(in_file);
    match held {
        Held::Kind(kind) => format!("yes, a {} device", kind_name(kind)),
        Held::Gone => {
            "no (Warden no longer knows this laptop's Device: a later login replaced it, or its \
                       person left the Team. Run `guard-local login`)"
                .to_owned()
        }
        Held::NoLaptopProfile => format!(
            "yes, a {in_file} device (Warden refuses it until an Admin gives its person a Laptop profile on \
             People)"
        ),
        Held::Unread(why) => {
            format!(
                "yes, a {in_file} device as of its login (Warden's kind couldn't be read: {why})"
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device_client::DeviceClient;
    use crate::lock::ANOTHER_RUN;
    use crate::safeagents::{Health, Layout, NO_UV_LINE, UV_HINT};
    use crate::service::fake::FakeManager;
    use crate::test_support::warden_stub::{Step, Stub, answer};
    use crate::test_support::{TEST_WAIT, refusing_origin};
    use crate::token_store::fake::FakeKeyring;
    use crate::token_store::{KEYRING_SERVICE, TokenStore};
    use std::sync::Mutex;

    const EXE: &str = "/opt/guard-local/guard-local";

    /// `status`'s `model calls:` line on a laptop that isn't linked.
    const NOT_LINKED: &str =
        "not through SafeAgents: this laptop isn't linked: run guard-local login";

    /// `status`'s `traces:` line on a laptop that isn't linked.
    const NO_TRACES: &str = "not sent: this laptop isn't linked";

    /// Links the sandbox as `login` would: `device.json` of `kind`, and a token in `keyring` for `url`.
    fn link(sandbox: &Sandbox, keyring: &FakeKeyring, url: &str, kind: &str) {
        write_device(sandbox, kind);
        keyring
            .save(&parse_origin(url).unwrap(), "wdt_token")
            .unwrap();
    }

    /// `device.json` of `kind`, with no token in any keyring.
    fn write_device(sandbox: &Sandbox, kind: &str) {
        std::fs::create_dir_all(sandbox.paths.state_dir()).unwrap();
        std::fs::write(
            sandbox.paths.device_file(),
            format!(r#"{{"device_id":"dev_1","kind":"{kind}","team":"org_test"}}"#),
        )
        .unwrap();
    }

    fn device_body(kind: DeviceKind) -> String {
        serde_json::to_string(&DeviceBody {
            device_id: "dev_1".try_into().unwrap(),
            kind,
            last_seen_at: None,
        })
        .unwrap()
    }

    #[test]
    fn status_shows_the_kind_warden_holds() {
        for (in_file, held, said) in [
            ("company", DeviceKind::Personal, "a Personal device"),
            ("personal", DeviceKind::Company, "a Company device"),
        ] {
            let stub = Stub::start(vec![answer(200, device_body(held))]);
            let (sandbox, manager) = (sandbox(), FakeManager::new());
            let keyring = Arc::new(FakeKeyring::new());
            install_with(&sandbox, &manager, stub.url.as_str(), false)
                .0
                .unwrap();
            link(&sandbox, &keyring, stub.url.as_str(), in_file);
            let device = std::fs::read(sandbox.paths.device_file()).unwrap();

            let (running, out) = status_asking(&sandbox, &manager, &keyring);

            assert!(running);
            assert!(out.ends_with(&format!("\nlinked: yes, {said}\n")), "{out}");
            assert_eq!(std::fs::read(sandbox.paths.device_file()).unwrap(), device);
            let asked = stub.asked();
            assert_eq!(asked.len(), 1, "{asked:?}: {out}");
            assert_eq!(asked[0].line, "GET /api/v1/device", "{out}");
            assert_eq!(asked[0].header("authorization"), Some("Bearer wdt_token"));
            assert!(!out.contains("wdt_token"), "{out}");
        }
    }

    #[test]
    fn status_says_why_warden_s_kind_could_not_be_read() {
        let refusal = |code: &str, error: &str| format!(r#"{{"error":"{error}","code":"{code}"}}"#);
        // Each row runs `status` twice: with the service running, then stopped.
        fn twice(step: impl Fn() -> Step) -> Warden {
            Warden::Stub(vec![step(), step()])
        }
        /// What is at the Warden URL.
        enum Warden {
            /// A stub that takes these steps (no steps: it's never asked).
            Stub(Vec<Step>),
            /// An address that refuses every connection.
            Refusing,
        }
        /// One case: what Warden is, what the keyring holds, and what the `linked:` line starts with and says.
        struct Row {
            name: &'static str,
            warden: Warden,
            keyring: Keyring,
            starts: &'static str,
            says: &'static [&'static str],
        }
        enum Keyring {
            Token,
            Empty,
            NotAnswering,
        }
        const UNREAD: &str =
            "linked: yes, a Company device as of its login (Warden's kind couldn't be read: ";
        let rows = [
            Row {
                name: "401",
                warden: twice(|| answer(401, refusal("bad_token", "Not a valid Device token"))),
                keyring: Keyring::Token,
                starts: "linked: no (",
                says: &["no longer knows", "`guard-local login`"],
            },
            Row {
                // The status alone says the token is gone, whatever the cut-off body held.
                name: "401 cut off",
                warden: twice(|| {
                    Step::CutOff(401, refusal("bad_token", "Not a valid Device token"))
                }),
                keyring: Keyring::Token,
                starts: "linked: no (",
                says: &["no longer knows", "`guard-local login`"],
            },
            Row {
                name: "403 no_laptop_profile",
                warden: twice(|| answer(403, refusal("no_laptop_profile", "no Laptop profile"))),
                keyring: Keyring::Token,
                starts: "linked: yes, a Company device (",
                says: &["Laptop profile on People"],
            },
            Row {
                name: "no token",
                warden: Warden::Stub(vec![]),
                keyring: Keyring::Empty,
                starts: UNREAD,
                says: &["no Device token"],
            },
            Row {
                name: "keyring not answering",
                warden: Warden::Stub(vec![]),
                keyring: Keyring::NotAnswering,
                starts: UNREAD,
                says: &["the Secret Service is locked"],
            },
            Row {
                name: "refused connection",
                warden: Warden::Refusing,
                keyring: Keyring::Token,
                starts: UNREAD,
                says: &["no answer from"],
            },
            Row {
                name: "connection closed unanswered",
                warden: Warden::Stub(vec![Step::CloseUnanswered]),
                keyring: Keyring::Token,
                starts: UNREAD,
                says: &["no answer from"],
            },
            Row {
                name: "500",
                warden: twice(|| answer(500, "oops".to_owned())),
                keyring: Keyring::Token,
                starts: UNREAD,
                says: &["500 Internal Server Error"],
            },
        ];
        for row in rows {
            let name = row.name;
            let never_asked = matches!(&row.warden, Warden::Stub(steps) if steps.is_empty());
            // Each held for the whole row: the refusing address keeps any other socket off its port meanwhile.
            let (url, stub, _refusing) = match row.warden {
                Warden::Stub(steps) => {
                    let stub = Stub::start(steps);
                    (stub.url.clone(), Some(stub), None)
                }
                Warden::Refusing => {
                    let (held, url) = refusing_origin();
                    (url, None, Some(held))
                }
            };
            let (sandbox, manager) = (sandbox(), FakeManager::new());
            install_with(&sandbox, &manager, url.as_str(), false)
                .0
                .unwrap();
            write_device(&sandbox, "company");
            let keyring = Arc::new(match row.keyring {
                Keyring::NotAnswering => FakeKeyring::not_answering("the Secret Service is locked"),
                Keyring::Empty => FakeKeyring::new(),
                Keyring::Token => {
                    let keyring = FakeKeyring::new();
                    keyring.save(&url, "wdt_token").unwrap();
                    keyring
                }
            });
            let device = std::fs::read(sandbox.paths.device_file()).unwrap();

            let mut outs = Vec::new();
            for (state, exits_running) in [
                (ServiceState::Running, true),
                (ServiceState::Stopped, false),
            ] {
                manager.state.set(state);
                let (running, out) = status_asking(&sandbox, &manager, &keyring);
                outs.push(out.clone());
                assert_eq!(running, exits_running, "{name}: {out}");
                let line = out.lines().last().unwrap();
                assert!(line.starts_with(row.starts), "{name}: {out}");
                for said in row.says {
                    assert!(line.contains(said), "{name}: {out}");
                }
                assert!(!out.contains("wdt_token"), "{name}: {out}");
            }
            assert_eq!(
                std::fs::read(sandbox.paths.device_file()).unwrap(),
                device,
                "{name}"
            );
            if never_asked {
                let asked = stub.map(|stub| stub.asked()).unwrap_or_default();
                assert!(asked.is_empty(), "{name}: {asked:?}: {outs:?}");
            }
        }
    }

    /// A keyring waiting for a person: a locked collection, or a Keychain prompt. Each read blocks until the test
    /// drops `answer`.
    struct WaitingKeyring {
        answer: Mutex<std::sync::mpsc::Receiver<()>>,
    }

    impl TokenStore for WaitingKeyring {
        fn check(&self, _warden: &Origin) -> Result<(), String> {
            unreachable!("status only loads")
        }
        fn save(&self, _warden: &Origin, _token: &str) -> Result<(), String> {
            unreachable!("status only loads")
        }
        fn delete(&self, _warden: &Origin) -> Result<(), String> {
            unreachable!("status only loads")
        }
        fn load(&self, _warden: &Origin) -> Result<Option<String>, String> {
            let _ = self.answer.lock().unwrap().recv();
            Ok(Some("wdt_token".to_owned()))
        }
        fn load_without_prompt(&self, _warden: &Origin) -> Result<Option<String>, String> {
            unreachable!("status loads with `load`")
        }
    }

    #[test]
    fn status_gives_up_on_a_keyring_that_does_not_answer_within_its_wait() {
        let stub = Stub::start(vec![]);
        let (sandbox, manager) = (sandbox(), FakeManager::new());
        install_with(&sandbox, &manager, stub.url.as_str(), false)
            .0
            .unwrap();
        write_device(&sandbox, "company");
        let (_person, answer) = std::sync::mpsc::channel();
        let keyring = Arc::new(WaitingKeyring {
            answer: Mutex::new(answer),
        });

        let started = std::time::Instant::now();
        let (running, out) = status_with(
            &sandbox,
            &manager,
            keyring,
            DeviceClient::waiting_at_most(STATUS_WAIT),
            Duration::from_millis(300),
        );

        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{:?}",
            started.elapsed()
        );
        assert!(running, "{out}");
        assert!(
            out.ends_with(
                "\nlinked: yes, a Company device as of its login (Warden's kind couldn't be read: the OS keyring \
                 didn't answer within 0.3 seconds: it may be locked, or waiting for someone to allow access)\n"
            ),
            "{out}"
        );
        assert!(stub.asked().is_empty(), "{:?}", stub.asked());
    }

    #[test]
    fn status_gives_warden_only_what_is_left_of_the_wait() {
        // Bound, so the connection is taken, but never accepted, so no answer comes; the client alone would wait 30 s.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (sandbox, manager) = (sandbox(), FakeManager::new());
        install_with(&sandbox, &manager, &url, false).0.unwrap();
        let keyring = Arc::new(FakeKeyring::new());
        link(&sandbox, &keyring, &url, "company");

        let started = std::time::Instant::now();
        let (running, out) = status_with(
            &sandbox,
            &manager,
            keyring,
            DeviceClient::new(),
            Duration::from_millis(300),
        );

        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{:?}",
            started.elapsed()
        );
        assert!(running, "{out}");
        assert!(
            out.ends_with(&format!(
                "\nlinked: yes, a Company device as of its login (Warden's kind couldn't be read: no answer from \
                 {url}{DEVICE_PATH} within 0.3 seconds)\n"
            )),
            "{out}"
        );
        assert!(!out.contains("wdt_token"), "{out}");
    }

    #[test]
    fn status_on_a_linked_laptop_whose_config_cannot_be_read_says_so() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        let keyring = Arc::new(FakeKeyring::new());
        link(&sandbox, &keyring, "https://warden.test", "company");
        std::fs::write(sandbox.paths.config_file(), "{}").unwrap();
        let error = config::load(&sandbox.paths).unwrap_err();

        let (_, out) = status_asking(&sandbox, &manager, &keyring);

        assert!(
            out.ends_with(&format!(
                "\nlinked: yes, a Company device as of its login (Warden's kind couldn't be read: Guard Local \
                 couldn't read its config: {error})\n"
            )),
            "{out}"
        );
        assert_eq!(keyring.calls(), ["save"], "only link's save");
    }

    #[test]
    fn status_with_a_device_json_that_is_not_json_says_linked_unknown_and_why() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        std::fs::write(sandbox.paths.device_file(), "not json").unwrap();
        let (_, out) = status_of(&sandbox, &manager);
        assert!(out.contains("\nlinked: unknown ("), "{out}");
        assert!(out.contains("device.json"), "{out}");
    }

    #[test]
    fn install_run_again_on_a_linked_laptop_keeps_it_linked() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let keyring = FakeKeyring::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        link(&sandbox, &keyring, "https://warden.test", "company");
        let device = std::fs::read(sandbox.paths.device_file()).unwrap();

        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();

        assert_eq!(std::fs::read(sandbox.paths.device_file()).unwrap(), device);
        assert_eq!(
            keyring.token("https://warden.test"),
            Some("wdt_token".to_owned())
        );
    }

    #[test]
    fn uninstall_deletes_the_device_token_from_the_keyring() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let keyring = FakeKeyring::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        link(&sandbox, &keyring, "https://warden.test", "company");

        uninstall(&sandbox.paths, &manager, &keyring, &mut Vec::new()).unwrap();

        assert_eq!(keyring.token("https://warden.test"), None);
        assert!(keyring.entries.lock().unwrap().is_empty());
        assert!(!sandbox.paths.state_dir().exists());
    }

    #[test]
    fn uninstall_with_a_keyring_that_does_not_answer_removes_the_rest_and_says_the_token_may_be_left()
     {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        link(
            &sandbox,
            &FakeKeyring::new(),
            "https://warden.test",
            "company",
        );
        let keyring = FakeKeyring::not_answering("no Secret Service on the session bus");
        let mut out = Vec::new();

        uninstall(&sandbox.paths, &manager, &keyring, &mut out).unwrap();

        let out = String::from_utf8(out).unwrap();
        assert_eq!(keyring.calls(), ["delete"]);
        assert!(!sandbox.paths.systemd_unit().exists());
        assert!(!sandbox.paths.config_dir().exists());
        assert!(!sandbox.paths.state_dir().exists());
        assert!(out.contains("may still be in the OS keyring"), "{out}");
        assert!(
            out.contains("no Secret Service on the session bus"),
            "{out}"
        );
        assert!(
            out.contains(&format!(
                "secret-tool clear service {KEYRING_SERVICE} username https://warden.test"
            )),
            "{out}"
        );
    }

    #[test]
    fn uninstall_with_a_device_json_but_no_config_says_the_token_may_be_left_and_how_to_remove_it()
    {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let keyring = FakeKeyring::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        link(&sandbox, &keyring, "https://warden.test", "company");
        std::fs::remove_file(sandbox.paths.config_file()).unwrap();
        let mut out = Vec::new();

        uninstall(&sandbox.paths, &manager, &keyring, &mut out).unwrap();

        let out = String::from_utf8(out).unwrap();
        assert!(keyring.calls().iter().all(|call| *call != "delete"));
        assert!(!sandbox.paths.state_dir().exists());
        assert!(out.contains("may still be in the OS keyring"), "{out}");
        assert!(
            out.contains(&format!("secret-tool clear service {KEYRING_SERVICE}")),
            "{out}"
        );
    }

    #[test]
    fn uninstall_on_a_laptop_never_linked_leaves_the_keyring_alone_and_says_nothing_of_a_token() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        let keyring = FakeKeyring::not_answering("no Secret Service on the session bus");
        let mut out = Vec::new();

        uninstall(&sandbox.paths, &manager, &keyring, &mut out).unwrap();

        let out = String::from_utf8(out).unwrap();
        assert!(keyring.calls().is_empty(), "{:?}", keyring.calls());
        assert!(!out.contains("Device token may still be"), "{out}");
        assert!(!sandbox.paths.config_dir().exists());
        assert!(!sandbox.paths.state_dir().exists());
    }

    #[test]
    fn a_failure_and_the_token_line_join_with_one_full_stop() {
        let line = "The Device token may still be in the OS keyring.";
        for message in [
            "couldn't stop it: run it again.",
            "couldn't stop it: run it again",
        ] {
            let joined = followed_by(Failure::new(message), Some(line)).message;
            assert_eq!(
                joined,
                format!("couldn't stop it: run it again. {line}"),
                "from {message:?}"
            );
        }
        let alone = followed_by(Failure::new("couldn't stop it."), None).message;
        assert_eq!(alone, "couldn't stop it.");
    }

    #[test]
    fn uninstall_that_cannot_remove_a_file_still_says_the_token_may_be_left() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        link(
            &sandbox,
            &FakeKeyring::new(),
            "https://warden.test",
            "company",
        );
        // A folder where the unit goes: removing it as a file fails, even as root.
        std::fs::remove_file(sandbox.paths.systemd_unit()).unwrap();
        std::fs::create_dir(sandbox.paths.systemd_unit()).unwrap();
        let keyring = FakeKeyring::not_answering("no Secret Service on the session bus");

        let failure = uninstall(&sandbox.paths, &manager, &keyring, &mut Vec::new()).unwrap_err();

        assert!(
            failure.message.contains("may still be in the OS keyring"),
            "{failure}"
        );
        assert!(
            failure.message.contains(&format!(
                "secret-tool clear service {KEYRING_SERVICE} username https://warden.test"
            )),
            "{failure}"
        );
    }

    #[test]
    fn install_with_a_new_warden_url_on_a_linked_laptop_is_refused_and_changes_nothing() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let keyring = FakeKeyring::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        link(&sandbox, &keyring, "https://warden.test", "company");
        let before: Vec<Vec<u8>> = [
            sandbox.paths.config_file(),
            sandbox.paths.device_file(),
            sandbox.paths.systemd_unit(),
        ]
        .iter()
        .map(|file| std::fs::read(file).unwrap())
        .collect();

        let (result, _) = install_with(&sandbox, &manager, "https://other.test", false);

        let failure = result.unwrap_err();
        assert!(failure.message.contains("https://warden.test"), "{failure}");
        assert!(
            failure.message.contains("guard-local service uninstall"),
            "{failure}"
        );
        assert_eq!(
            manager.calls(),
            ["probe", "activate"],
            "it went on after the refusal"
        );
        let after: Vec<Vec<u8>> = [
            sandbox.paths.config_file(),
            sandbox.paths.device_file(),
            sandbox.paths.systemd_unit(),
        ]
        .iter()
        .map(|file| std::fs::read(file).unwrap())
        .collect();
        assert_eq!(after, before);
        assert_eq!(
            keyring.token("https://warden.test"),
            Some("wdt_token".to_owned())
        );
    }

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

    /// `install`, finding no `uv` (the sandbox's `.local/bin` has none).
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
            None,
            &mut out,
        );
        (result, String::from_utf8(out).unwrap())
    }

    /// `install` for `https://warden.test`, looking for `uv` on `search_path`.
    fn install_finding(
        sandbox: &Sandbox,
        manager: &FakeManager,
        search_path: Option<&std::ffi::OsStr>,
    ) -> (Result<(), Failure>, String) {
        let mut out = Vec::new();
        let result = install(
            &sandbox.paths,
            manager,
            "https://warden.test",
            Path::new(EXE),
            false,
            search_path,
            &mut out,
        );
        (result, String::from_utf8(out).unwrap())
    }

    fn status_of(sandbox: &Sandbox, manager: &FakeManager) -> (bool, String) {
        status_asking(sandbox, manager, &Arc::new(FakeKeyring::new()))
    }

    /// `status` with `keyring`, asking Warden over real HTTP, with `TEST_WAIT` rather than `STATUS_WAIT`. The wait has
    /// tests of its own, which call `status_with`.
    fn status_asking(
        sandbox: &Sandbox,
        manager: &FakeManager,
        keyring: &Arc<FakeKeyring>,
    ) -> (bool, String) {
        status_with(
            sandbox,
            manager,
            keyring.clone(),
            DeviceClient::new(),
            TEST_WAIT,
        )
    }

    /// `status` with any keyring and client, giving them `wait` together.
    fn status_with(
        sandbox: &Sandbox,
        manager: &FakeManager,
        keyring: Arc<dyn TokenStore + Send + Sync>,
        api: DeviceClient,
        wait: Duration,
    ) -> (bool, String) {
        let mut out = Vec::new();
        let running = status(
            &sandbox.paths,
            manager,
            keyring,
            Arc::new(api),
            wait,
            &mut out,
        )
        .unwrap();
        (running, String::from_utf8(out).unwrap())
    }

    #[test]
    fn install_writes_the_config_and_the_unit_then_starts_the_service() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let (result, out) = install_with(&sandbox, &manager, "https://warden.test", false);
        assert_eq!(result, Ok(()));
        assert_eq!(manager.calls(), ["probe", "activate"]);
        assert_eq!(
            config::load(&sandbox.paths).unwrap(),
            Some(Config {
                warden_url: parse_origin("https://warden.test").unwrap(),
                uv: None,
            })
        );
        let unit = std::fs::read_to_string(sandbox.paths.systemd_unit()).unwrap();
        assert_eq!(unit, format!("fake unit running {EXE} run\n"));
        assert!(sandbox.paths.state_dir().is_dir());
        assert!(out.contains("https://warden.test"), "{out}");
    }

    #[test]
    fn install_run_again_replaces_the_config_and_restarts() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        install_with(&sandbox, &manager, "https://other.test", false)
            .0
            .unwrap();
        assert_eq!(manager.calls(), ["probe", "activate", "probe", "activate"]);
        let (running, out) = status_of(&sandbox, &manager);
        assert!(running);
        assert!(out.contains("https://other.test"), "{out}");
        assert!(!out.contains("https://warden.test"), "{out}");
    }

    #[test]
    fn install_refuses_a_url_that_is_not_an_http_origin_and_writes_nothing() {
        // origin.rs's tests cover each kind of bad URL; this one shows install stops on one before writing.
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let (result, _) = install_with(&sandbox, &manager, "ftp://x", false);
        let failure = result.unwrap_err();
        assert!(failure.message.contains("--warden-url"), "{failure}");
        assert_ne!(failure.code, 0);
        assert_eq!(entries(&sandbox.paths), Vec::<String>::new());
        assert_eq!(manager.calls(), Vec::<&str>::new());
    }

    #[test]
    fn install_that_fails_to_start_takes_back_what_it_wrote() {
        let sandbox = sandbox();
        let manager = FakeManager::failing_to_start("`systemctl --user restart` failed");
        let (result, _) = install_with(&sandbox, &manager, "https://warden.test", false);
        let failure = result.unwrap_err();
        assert!(failure.message.contains("restart` failed"), "{failure}");
        assert!(
            failure.message.contains("guard-local service uninstall"),
            "{failure}"
        );
        assert_eq!(entries(&sandbox.paths), Vec::<String>::new());
    }

    #[test]
    fn install_run_again_that_fails_to_start_puts_back_the_old_config_and_unit() {
        let sandbox = sandbox();
        install_with(&sandbox, &FakeManager::new(), "https://warden.test", false)
            .0
            .unwrap();
        let before = entries(&sandbox.paths);
        let unit_before = std::fs::read_to_string(sandbox.paths.systemd_unit()).unwrap();

        let manager = FakeManager::failing_to_start("restart failed");
        let mut out = Vec::new();
        let result = install(
            &sandbox.paths,
            &manager,
            "https://other.test",
            Path::new("/opt/elsewhere/guard-local"),
            false,
            None,
            &mut out,
        );
        assert!(result.is_err());
        assert_eq!(entries(&sandbox.paths), before);
        assert_eq!(
            config::load(&sandbox.paths)
                .unwrap()
                .unwrap()
                .warden_url
                .to_string(),
            "https://warden.test"
        );
        assert_eq!(
            std::fs::read_to_string(sandbox.paths.systemd_unit()).unwrap(),
            unit_before
        );
    }

    #[test]
    fn install_refuses_when_the_service_manager_does_not_answer_and_writes_nothing() {
        let sandbox = sandbox();
        let manager =
            FakeManager::not_answering("the systemd user manager doesn't answer (no bus)");
        let (result, _) = install_with(&sandbox, &manager, "https://warden.test", false);
        let failure = result.unwrap_err();
        assert!(failure.message.contains("doesn't answer"), "{failure}");
        assert_eq!(entries(&sandbox.paths), Vec::<String>::new());
        assert_eq!(manager.calls(), ["probe"]);
    }

    #[test]
    fn install_refuses_root_before_anything_else_and_writes_nothing() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let (result, _) = install_with(&sandbox, &manager, "https://warden.test", true);
        let failure = result.unwrap_err();
        assert!(failure.message.contains("root"), "{failure}");
        assert_eq!(entries(&sandbox.paths), Vec::<String>::new());
        assert_eq!(manager.calls(), Vec::<&str>::new());
    }

    #[test]
    fn status_with_no_config_says_not_set_up_not_installed_and_not_linked() {
        let sandbox = sandbox();
        let (keyring, stub) = (Arc::new(FakeKeyring::new()), Stub::start(vec![]));
        let (running, out) = status_with(
            &sandbox,
            &FakeManager::new(),
            keyring.clone(),
            DeviceClient::new(),
            STATUS_WAIT,
        );
        assert!(!running);
        assert_eq!(
            out,
            format!(
                "guard-local {VERSION}\nwarden: {NOT_SET_UP}\nservice: not installed\n\
                 safeagents: not running: not set up\nclaude settings: {NONE_ROUTED}\nother claude settings: none\n\
                 model calls: {NOT_LINKED}\ntraces: {NO_TRACES}\nlinked: no\n"
            )
        );
        assert_eq!(entries(&sandbox.paths), Vec::<String>::new());
        assert_eq!(keyring.calls(), Vec::<&str>::new());
        assert!(stub.asked().is_empty(), "{:?}", stub.asked());
    }

    #[test]
    fn status_with_an_invalid_config_says_not_set_up_why_and_still_shows_the_service() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        std::fs::write(sandbox.paths.config_file(), "{}").unwrap();
        let (running, out) = status_of(&sandbox, &manager);
        assert!(running);
        let error = config::load(&sandbox.paths).unwrap_err();
        assert_eq!(
            out,
            format!(
                "guard-local {VERSION}\nwarden: not set up ({error})\nservice: running\n\
                 safeagents: not running: not set up\nclaude settings: {NONE_ROUTED}\nother claude settings: none\n\
                 model calls: {NOT_LINKED}\ntraces: {NO_TRACES}\nlinked: no\n"
            )
        );
    }

    #[test]
    fn status_when_running_prints_the_url_and_is_true() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        let (running, out) = status_of(&sandbox, &manager);
        assert!(running);
        assert_eq!(
            out,
            format!(
                "guard-local {VERSION}\nwarden: https://warden.test\nservice: running\n\
                 safeagents: uv not found: {UV_HINT}\nclaude settings: {NONE_ROUTED}\nother claude settings: none\n\
                 model calls: {NOT_LINKED}\ntraces: {NO_TRACES}\nlinked: no\n"
            )
        );
    }

    #[test]
    fn status_with_uv_shows_what_safeagents_supervisor_last_said() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let tools = fake_uv(&sandbox);
        install_finding(&sandbox, &manager, Some(tools.as_os_str()))
            .0
            .unwrap();
        safeagents::write_health(&Layout::new(&sandbox.paths), &Health::Running).unwrap();
        let (_, out) = status_of(&sandbox, &manager);
        assert!(
            out.contains(&format!(
                "\nservice: running\nsafeagents: running on 127.0.0.1:8899 (flag)\n\
                 claude settings: {NONE_ROUTED}\nother claude settings: none\nmodel calls: {NOT_LINKED}\ntraces: {NO_TRACES}\nlinked: no\n"
            )),
            "{out}"
        );
        manager.state.set(ServiceState::Stopped);
        let (_, out) = status_of(&sandbox, &manager);
        assert!(
            out.contains("\nsafeagents: not running: the service isn't running\n"),
            "{out}"
        );
    }

    /// The `model calls:` line of `status`'s `out`.
    fn model_calls(out: &str) -> &str {
        out.lines()
            .find_map(|line| line.strip_prefix("model calls: "))
            .unwrap_or_else(|| panic!("no model calls line in {out}"))
    }

    /// A set-up, linked laptop whose SafeAgents answers, with these user settings.
    fn linked_and_running(settings: Option<&str>) -> (Sandbox, FakeManager) {
        let (sandbox, manager) = (sandbox(), FakeManager::new());
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        write_device(&sandbox, "company");
        safeagents::write_health(&Layout::new(&sandbox.paths), &Health::Running).unwrap();
        if let Some(settings) = settings {
            std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
            std::fs::write(sandbox.paths.claude_settings(), settings).unwrap();
        }
        (sandbox, manager)
    }

    /// User settings holding Guard Local's base URL, as the supervisor writes it.
    fn ours_in_settings() -> String {
        serde_json::json!({ "env": { "ANTHROPIC_BASE_URL": safeagents::base_url() } }).to_string()
    }

    #[test]
    fn status_says_model_calls_go_through_safeagents_when_linked_and_it_answers() {
        let (sandbox, manager) = linked_and_running(Some(&ours_in_settings()));
        let (_, out) = status_of(&sandbox, &manager);
        assert!(
            out.contains("\nsafeagents: running on 127.0.0.1:8899 (flag)\n"),
            "{out}"
        );
        assert!(
            out.contains("\nmodel calls: through SafeAgents (http://127.0.0.1:8899)\ntraces: "),
            "{out}"
        );
    }

    /// The `traces:` line of `status`'s `out`, which comes right after `model calls:`.
    fn traces(out: &str) -> &str {
        let mut lines = out.lines();
        lines
            .find(|line| line.starts_with("model calls: "))
            .unwrap_or_else(|| panic!("no model calls line in {out}"));
        lines
            .next()
            .and_then(|line| line.strip_prefix("traces: "))
            .unwrap_or_else(|| panic!("no traces line after model calls in {out}"))
    }

    /// Sets what login found of the developer's own telemetry in its shell; `None` is a device.json from before it
    /// looked.
    fn shell_had(sandbox: &Sandbox, names: Option<&[&str]>) {
        let mut device = LinkedDevice::load(&sandbox.paths).unwrap().unwrap();
        device.shell_telemetry =
            names.map(|names| names.iter().map(|&name| name.to_owned()).collect());
        device.save(&sandbox.paths).unwrap();
    }

    /// User settings holding Guard Local's base URL and its trace variables, beside `env`'s other entries.
    fn ours_and_traces(others: serde_json::Value) -> String {
        let mut env = env_with_traces(others);
        env["ANTHROPIC_BASE_URL"] = safeagents::base_url().into();
        serde_json::json!({ "env": env }).to_string()
    }

    #[test]
    fn status_says_where_claude_codes_traces_go_or_why_not_one_row_per_wording() {
        const RELAY: &str = "127.0.0.1:8898";
        /// One case: user settings, what login found in its shell, device.json's kind, and whether the service runs.
        struct Row {
            settings: String,
            shell: Option<&'static [&'static str]>,
            kind: &'static str,
            running: bool,
            /// The `traces:` line, given the settings file.
            said: fn(&str) -> String,
        }
        let checked: Option<&'static [&'static str]> = Some(&[]);
        let rows = [
            Row {
                settings: ours_and_traces(serde_json::json!({})),
                shell: checked,
                kind: "company",
                running: true,
                said: |_| {
                    format!(
                        "to your company's Langfuse, through Guard Local's relay (http://{RELAY})"
                    )
                },
            },
            Row {
                settings: ours_and_traces(serde_json::json!({})),
                shell: checked,
                kind: "company",
                running: false,
                said: |file| {
                    format!(
                        "Guard Local's trace variables are still in {file}, though the service isn't running: new \
                         Claude Code sessions' traces go nowhere"
                    )
                },
            },
            Row {
                settings: r#"{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:8787"}}"#.to_owned(),
                shell: checked,
                kind: "company",
                running: true,
                said: |_| {
                    "not sent: Claude Code's model calls don't go through SafeAgents (the `model calls:` line says \
                     why)"
                        .to_owned()
                },
            },
            Row {
                settings: ours_in_settings(),
                shell: Some(&["CLAUDE_CODE_ENABLE_TELEMETRY", "OTEL_TRACES_EXPORTER"]),
                kind: "company",
                running: true,
                said: |_| {
                    "not sent: CLAUDE_CODE_ENABLE_TELEMETRY, OTEL_TRACES_EXPORTER set in your shell at login, so \
                     Guard Local stays out of the way"
                        .to_owned()
                },
            },
            Row {
                settings: serde_json::json!({ "env": {
                    "ANTHROPIC_BASE_URL": safeagents::base_url(),
                    "OTEL_TRACES_EXPORTER": "otlp",
                } })
                .to_string(),
                shell: checked,
                kind: "company",
                running: true,
                said: |file| {
                    format!(
                        "not sent: OTEL_TRACES_EXPORTER set in {file}, so Guard Local stays out of the way"
                    )
                },
            },
            Row {
                // Added beside Guard Local's: the service's next re-check takes Guard Local's out, so status says so
                // now rather than "sent" (#1109).
                settings: ours_and_traces(serde_json::json!({ "OTEL_LOG_USER_PROMPTS": "1" })),
                shell: checked,
                kind: "company",
                running: true,
                said: |file| {
                    format!(
                        "not sent: OTEL_LOG_USER_PROMPTS set in {file}, so Guard Local stays out of the way"
                    )
                },
            },
            Row {
                settings: ours_in_settings(),
                shell: None,
                kind: "company",
                running: true,
                said: |_| {
                    "not sent: log in again so Guard Local can check your shell for telemetry of your own"
                        .to_owned()
                },
            },
            Row {
                settings: ours_in_settings(),
                shell: checked,
                kind: "personal",
                running: true,
                said: |_| "not sent: a Personal device sends no traces".to_owned(),
            },
            Row {
                settings: ours_in_settings(),
                shell: checked,
                kind: "company",
                running: true,
                said: |_| {
                    format!(
                        "not sent: the service holds no Langfuse target from Warden, or its relay can't listen on \
                         {RELAY}: its log says which"
                    )
                },
            },
        ];
        let mut outs = Vec::new();
        for row in rows {
            let (sandbox, manager) = linked_and_running(Some(&row.settings));
            write_device(&sandbox, row.kind);
            shell_had(&sandbox, row.shell);
            if !row.running {
                manager.state.set(ServiceState::Stopped);
            }
            let file = sandbox.paths.claude_settings().display().to_string();
            let (_, out) = status_of(&sandbox, &manager);
            assert_eq!(traces(&out), (row.said)(&file), "{out}");
            outs.push(out);
        }
        // Not linked.
        let (sandbox, manager) = (sandbox(), FakeManager::new());
        let (_, out) = status_of(&sandbox, &manager);
        assert_eq!(traces(&out), "not sent: this laptop isn't linked", "{out}");
        outs.push(out);

        for out in outs {
            let line = traces(&out);
            for never in [
                "pk-lf-",
                "sk-lf-",
                "langfuse.",
                "https://",
                "otlp",
                "http/json",
            ] {
                assert!(!line.contains(never), "{never} in {line}");
            }
        }
    }

    #[test]
    fn status_says_traces_are_not_sent_from_a_device_warden_holds_as_personal() {
        // device.json still says Company; Warden's answer wins, as it does on the `linked:` line.
        let stub = Stub::start(vec![answer(200, device_body(DeviceKind::Personal))]);
        let (sandbox, manager) = (sandbox(), FakeManager::new());
        let keyring = Arc::new(FakeKeyring::new());
        install_with(&sandbox, &manager, stub.url.as_str(), false)
            .0
            .unwrap();
        link(&sandbox, &keyring, stub.url.as_str(), "company");
        shell_had(&sandbox, Some(&[]));
        safeagents::write_health(&Layout::new(&sandbox.paths), &Health::Running).unwrap();
        std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
        std::fs::write(sandbox.paths.claude_settings(), ours_in_settings()).unwrap();

        let (_, out) = status_asking(&sandbox, &manager, &keyring);

        assert_eq!(
            traces(&out),
            "not sent: a Personal device sends no traces",
            "{out}"
        );
    }

    /// The `claude settings:` line of `status`'s `out`.
    fn claude_settings_line(out: &str) -> &str {
        out.lines()
            .find_map(|line| line.strip_prefix("claude settings: "))
            .unwrap_or_else(|| panic!("no claude settings line in {out}"))
    }

    /// Routes `dir` in the sandbox's device.json, as a login with `CLAUDE_CONFIG_DIR` set to it would.
    fn route(sandbox: &Sandbox, dir: &Path) {
        let mut device = LinkedDevice::load(&sandbox.paths).unwrap().unwrap();
        device.claude_config_dir = Some(dir.to_path_buf());
        device.save(&sandbox.paths).unwrap();
    }

    #[test]
    fn status_names_the_routed_folder_and_where_it_came_from_or_that_none_is_routed() {
        let (sandbox, manager) = linked_and_running(None);
        assert_eq!(
            claude_settings_line(&status_of(&sandbox, &manager).1),
            format!("{} (the default)", sandbox.paths.claude_dir().display())
        );

        let work = sandbox.paths.root().join(".claude-work");
        route(&sandbox, &work);
        assert_eq!(
            claude_settings_line(&status_of(&sandbox, &manager).1),
            format!("{} (CLAUDE_CONFIG_DIR at login)", work.display())
        );

        std::fs::remove_file(sandbox.paths.device_file()).unwrap();
        assert_eq!(
            claude_settings_line(&status_of(&sandbox, &manager).1),
            "none routed: this laptop isn't linked"
        );
    }

    /// The `other claude settings:` line of `status`'s `out`, which comes right after `claude settings:`.
    fn other_claude_settings_line(out: &str) -> &str {
        let mut lines = out.lines();
        lines
            .find(|line| line.starts_with("claude settings: "))
            .unwrap_or_else(|| panic!("no claude settings line in {out}"));
        lines
            .next()
            .and_then(|line| line.strip_prefix("other claude settings: "))
            .unwrap_or_else(|| {
                panic!("no other claude settings line after claude settings in {out}")
            })
    }

    #[test]
    fn status_says_none_with_no_other_claude_settings_folder() {
        let (sandbox, manager) = linked_and_running(None);
        assert_eq!(
            other_claude_settings_line(&status_of(&sandbox, &manager).1),
            "none"
        );
    }

    #[test]
    fn status_lists_another_claude_settings_folder_as_not_routed() {
        let (sandbox, manager) = linked_and_running(None);
        let personal = sandbox.paths.root().join(".claude-personal");
        std::fs::create_dir_all(&personal).unwrap();
        std::fs::write(personal.join(".claude.json"), "{}").unwrap();
        assert_eq!(
            other_claude_settings_line(&status_of(&sandbox, &manager).1),
            format!("{} (not routed)", personal.display())
        );
    }

    #[test]
    fn status_says_other_claude_settings_are_unknown_with_a_device_json_that_is_not_json() {
        let (sandbox, manager) = linked_and_running(None);
        std::fs::write(sandbox.paths.device_file(), "not json").unwrap();
        let (_, out) = status_of(&sandbox, &manager);
        assert!(
            other_claude_settings_line(&out).starts_with("unknown ("),
            "{out}"
        );
    }

    #[test]
    fn status_with_a_device_json_it_cannot_read_says_model_calls_are_unknown_as_claude_settings_are()
     {
        // #930 review: not the default folder's settings judged as if routed.
        let (sandbox, manager) = linked_and_running(Some(&ours_in_settings()));
        std::fs::write(sandbox.paths.device_file(), "not json").unwrap();

        let (_, out) = status_of(&sandbox, &manager);

        assert!(claude_settings_line(&out).starts_with("unknown ("), "{out}");
        let model_calls = model_calls(&out);
        assert!(model_calls.starts_with("unknown: "), "{out}");
        assert!(model_calls.contains("device.json"), "{out}");
        let default = sandbox.paths.claude_settings().display().to_string();
        assert!(!model_calls.contains(&default), "{out}");
    }

    #[test]
    fn status_reads_model_calls_from_the_routed_folders_settings_not_the_defaults() {
        let (sandbox, manager) = linked_and_running(Some(&ours_in_settings()));
        let work = sandbox.paths.root().join(".claude-work");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::write(work.join("settings.json"), "{}").unwrap();
        route(&sandbox, &work);
        assert_eq!(
            model_calls(&status_of(&sandbox, &manager).1),
            format!(
                "not through SafeAgents yet: Guard Local hasn't written its ANTHROPIC_BASE_URL into {}",
                work.join("settings.json").display()
            )
        );
    }

    #[test]
    fn status_says_through_only_once_user_settings_hold_guard_locals_base_url() {
        // #925 review: the line comes from the file a new session reads, not from the decision alone.
        use std::os::unix::fs::PermissionsExt;
        let (sandbox, manager) = linked_and_running(Some("{}"));
        let file = sandbox.paths.claude_settings().display().to_string();
        assert_eq!(
            model_calls(&status_of(&sandbox, &manager).1),
            format!(
                "not through SafeAgents yet: Guard Local hasn't written its ANTHROPIC_BASE_URL into {file}"
            )
        );
        std::fs::set_permissions(
            sandbox.paths.claude_settings(),
            std::fs::Permissions::from_mode(0o444),
        )
        .unwrap();
        assert_eq!(
            model_calls(&status_of(&sandbox, &manager).1),
            format!(
                "not through SafeAgents: {file} can't be changed: {file} isn't writable by its owner (mode 444)"
            )
        );
    }

    #[test]
    fn status_with_guard_locals_base_url_left_while_safeagents_is_down_says_new_sessions_still_call_it()
     {
        let (sandbox, manager) = linked_and_running(Some(&ours_in_settings()));
        manager.state.set(ServiceState::Stopped);
        let file = sandbox.paths.claude_settings().display().to_string();
        assert_eq!(
            model_calls(&status_of(&sandbox, &manager).1),
            format!(
                "sent to SafeAgents (http://127.0.0.1:8899) by Guard Local's ANTHROPIC_BASE_URL, still in {file}, \
                 though SafeAgents isn't running: new Claude Code sessions' model calls fail until it answers \
                 again or Guard Local takes it out"
            )
        );
    }

    #[test]
    fn status_names_a_base_url_in_user_settings_and_its_origin() {
        let (sandbox, manager) = linked_and_running(Some(
            r#"{"env":{"ANTHROPIC_BASE_URL":"http://dev:secret@127.0.0.1:8787/v1?key=abc"}}"#,
        ));
        let (_, out) = status_of(&sandbox, &manager);
        assert_eq!(
            model_calls(&out),
            format!(
                "not through SafeAgents: ANTHROPIC_BASE_URL is set in {} (http://127.0.0.1:8787), so Guard \
                 Local stays out of the way",
                sandbox.paths.claude_settings().display()
            )
        );
        assert!(!out.contains("secret"), "{out}");
    }

    #[test]
    fn status_with_safeagents_down_says_open_sessions_keep_calling_it_until_restarted() {
        let (sandbox, manager) = linked_and_running(None);
        let open_sessions = "not through SafeAgents: SafeAgents isn't running; Claude Code sessions started \
                             while it was in the path keep calling it until they're restarted";
        let health = Health::NotRunning {
            reason: "it exited (signal: 9)".to_owned(),
        };
        safeagents::write_health(&Layout::new(&sandbox.paths), &health).unwrap();
        assert_eq!(model_calls(&status_of(&sandbox, &manager).1), open_sessions);
        // A service that isn't running has no SafeAgents, whatever its last health said.
        safeagents::write_health(&Layout::new(&sandbox.paths), &Health::Running).unwrap();
        manager.state.set(ServiceState::Stopped);
        assert_eq!(model_calls(&status_of(&sandbox, &manager).1), open_sessions);
    }

    /// A folder holding an executable `uv`, as `PATH` would list it.
    fn fake_uv(sandbox: &Sandbox) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let tools = sandbox.paths.root().join("tools");
        std::fs::create_dir_all(&tools).unwrap();
        std::fs::write(tools.join("uv"), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(tools.join("uv"), std::fs::Permissions::from_mode(0o755)).unwrap();
        tools
    }

    #[test]
    fn install_records_the_absolute_path_of_the_uv_it_finds_on_the_path() {
        let sandbox = sandbox();
        let tools = fake_uv(&sandbox);
        let (result, out) = install_finding(&sandbox, &FakeManager::new(), Some(tools.as_os_str()));
        assert_eq!(result, Ok(()));
        let config = config::load(&sandbox.paths).unwrap().unwrap();
        assert_eq!(config.uv, Some(tools.join("uv")));
        assert!(!out.contains(NO_UV_LINE), "{out}");
    }

    #[test]
    fn install_without_uv_succeeds_and_prints_one_line_naming_uv_and_where_to_get_it() {
        let sandbox = sandbox();
        let (result, out) = install_finding(
            &sandbox,
            &FakeManager::new(),
            Some(std::ffi::OsStr::new("/nowhere")),
        );
        assert_eq!(result, Ok(()));
        assert_eq!(config::load(&sandbox.paths).unwrap().unwrap().uv, None);
        let uv_lines: Vec<&str> = out.lines().filter(|line| line.contains("uv")).collect();
        assert_eq!(uv_lines, [NO_UV_LINE], "{out}");
        assert!(NO_UV_LINE.contains("https://docs.astral.sh/uv/"));
    }

    /// A config for `https://warden.test` recording `uv`, as an earlier `service install` wrote it.
    fn recorded(sandbox: &Sandbox, uv: PathBuf) {
        let warden_url = parse_origin("https://warden.test").unwrap();
        config::save(
            &sandbox.paths,
            &Config {
                warden_url,
                uv: Some(uv),
            },
        )
        .unwrap();
    }

    fn saved_uv(sandbox: &Sandbox) -> Option<PathBuf> {
        config::load(&sandbox.paths).unwrap().unwrap().uv
    }

    /// No `uv` on it, and the sandbox's `.local/bin` has none.
    const EMPTY_PATH: &str = "";

    #[test]
    fn install_finding_no_uv_keeps_the_recorded_one_while_it_is_still_executable() {
        let sandbox = sandbox();
        let kept = fake_uv(&sandbox).join("uv");
        recorded(&sandbox, kept.clone());
        let (result, out) =
            install_finding(&sandbox, &FakeManager::new(), Some(OsStr::new(EMPTY_PATH)));
        assert_eq!(result, Ok(()));
        assert_eq!(saved_uv(&sandbox), Some(kept));
        assert!(!out.contains(NO_UV_LINE), "{out}");
    }

    #[test]
    fn install_finding_no_uv_drops_a_recorded_one_that_is_gone() {
        let sandbox = sandbox();
        recorded(&sandbox, sandbox.paths.root().join("gone/uv"));
        let (result, out) =
            install_finding(&sandbox, &FakeManager::new(), Some(OsStr::new(EMPTY_PATH)));
        assert_eq!(result, Ok(()));
        assert_eq!(saved_uv(&sandbox), None);
        assert!(out.contains(NO_UV_LINE), "{out}");
    }

    #[test]
    fn install_finding_no_uv_drops_a_recorded_relative_one_though_it_is_executable_from_here() {
        // #929: the service runs from another folder, so a relative uv in a hand-edited config isn't one it can run.
        let sandbox = sandbox();
        let relative = crate::test_support::relative_uv::relative_uv();
        recorded(&sandbox, relative.path.clone());
        let (result, out) =
            install_finding(&sandbox, &FakeManager::new(), Some(OsStr::new(EMPTY_PATH)));
        assert_eq!(result, Ok(()));
        assert_eq!(saved_uv(&sandbox), None);
        assert!(out.contains(NO_UV_LINE), "{out}");
    }

    #[test]
    fn install_finding_a_uv_on_the_path_records_it_not_the_earlier_one() {
        let sandbox = sandbox();
        recorded(&sandbox, fake_uv(&sandbox).join("uv"));
        let other = sandbox.paths.root().join("other");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::copy(sandbox.paths.root().join("tools/uv"), other.join("uv")).unwrap();
        let (result, _) = install_finding(&sandbox, &FakeManager::new(), Some(other.as_os_str()));
        assert_eq!(result, Ok(()));
        assert_eq!(saved_uv(&sandbox), Some(other.join("uv")));
    }

    #[test]
    fn install_without_uv_says_nothing_of_uv_when_safeagents_is_installed_at_the_pin() {
        let sandbox = sandbox();
        safeagents::mark_installed(&Layout::new(&sandbox.paths), safeagents::SAFEAGENTS_PIN)
            .unwrap();
        let (result, out) =
            install_finding(&sandbox, &FakeManager::new(), Some(OsStr::new(EMPTY_PATH)));
        assert_eq!(result, Ok(()));
        assert_eq!(saved_uv(&sandbox), None);
        assert!(!out.contains(NO_UV_LINE), "{out}");
    }

    #[test]
    fn status_when_stopped_is_false() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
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
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        let mut out = Vec::new();
        uninstall(&sandbox.paths, &manager, &FakeKeyring::new(), &mut out).unwrap();
        assert_eq!(manager.calls()[2..], ["deactivate", "forget"]);
        assert!(!sandbox.paths.systemd_unit().exists());
        assert!(!sandbox.paths.config_dir().exists());
        assert!(!sandbox.paths.state_dir().exists());
        let (running, status) = status_of(&sandbox, &manager);
        assert!(!running);
        assert!(status.contains("\nservice: not installed\n"), "{status}");
    }

    const NO_ANSWER: &str =
        "the systemd user manager doesn't answer (no bus): run this from your own login session";

    #[test]
    fn status_when_the_manager_does_not_answer_still_prints_the_version_and_url() {
        let sandbox = sandbox();
        install_with(&sandbox, &FakeManager::new(), "https://warden.test", false)
            .0
            .unwrap();
        let (running, out) = status_of(&sandbox, &FakeManager::not_answering(NO_ANSWER));
        assert!(!running);
        assert_eq!(
            out,
            format!(
                "guard-local {VERSION}\nwarden: https://warden.test\nservice: unknown ({NO_ANSWER})\n\
                 safeagents: uv not found: {UV_HINT}\nclaude settings: {NONE_ROUTED}\nother claude settings: none\n\
                 model calls: {NOT_LINKED}\ntraces: {NO_TRACES}\nlinked: no\n"
            )
        );
    }

    #[test]
    fn uninstall_when_the_manager_does_not_answer_still_removes_the_files_and_says_so() {
        let sandbox = sandbox();
        install_with(&sandbox, &FakeManager::new(), "https://warden.test", false)
            .0
            .unwrap();
        let mut out = Vec::new();
        let failure = uninstall(
            &sandbox.paths,
            &FakeManager::not_answering(NO_ANSWER),
            &FakeKeyring::new(),
            &mut out,
        )
        .unwrap_err();
        assert!(failure.message.contains("login session"), "{failure}");
        assert!(!sandbox.paths.systemd_unit().exists());
        assert!(!sandbox.paths.config_dir().exists());
        assert!(!sandbox.paths.state_dir().exists());
    }

    /// Runs `during` while the install's service starts, that is, while the install holds its lock.
    fn install_while(
        sandbox: &Sandbox,
        manager: &FakeManager,
        url: &str,
        during: impl FnOnce(&Paths) -> Result<(), Failure> + 'static,
    ) -> ((Result<(), Failure>, String), Result<(), Failure>) {
        let paths = sandbox.paths.clone();
        let other = std::rc::Rc::new(std::cell::RefCell::new(None));
        let slot = other.clone();
        manager.during_activate(move || *slot.borrow_mut() = Some(during(&paths)));
        let install = install_with(sandbox, manager, url, false);
        let other = other.take().expect("the other run ran during activate");
        (install, other)
    }

    #[test]
    fn an_install_started_during_an_install_is_refused_and_the_first_url_stays() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let ((result, out), second) =
            install_while(&sandbox, &manager, "https://warden.test", |paths| {
                install(
                    paths,
                    &FakeManager::new(),
                    "https://other.test",
                    Path::new(EXE),
                    false,
                    None,
                    &mut Vec::new(),
                )
            });
        let refused = second.unwrap_err();
        assert!(refused.message.contains(ANOTHER_RUN), "{refused}");
        assert_ne!(refused.code, 0);
        assert_eq!(result, Ok(()));
        assert!(out.contains("https://warden.test"), "{out}");
        let (running, status) = status_of(&sandbox, &manager);
        assert!(running);
        assert!(status.contains("warden: https://warden.test\n"), "{status}");
    }

    #[test]
    fn an_uninstall_started_during_an_install_is_refused_and_leaves_the_install_whole() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let ((result, _), uninstalled) =
            install_while(&sandbox, &manager, "https://warden.test", |paths| {
                uninstall(
                    paths,
                    &FakeManager::new(),
                    &FakeKeyring::new(),
                    &mut Vec::new(),
                )
            });
        let refused = uninstalled.unwrap_err();
        assert!(refused.message.contains(ANOTHER_RUN), "{refused}");
        assert_eq!(result, Ok(()));
        assert!(sandbox.paths.systemd_unit().exists());
        assert!(sandbox.paths.state_dir().is_dir());
        let (running, status) = status_of(&sandbox, &manager);
        assert!(running);
        assert!(status.contains("warden: https://warden.test\n"), "{status}");
    }

    #[test]
    fn an_install_or_uninstall_started_during_a_login_is_refused_naming_a_login() {
        // A login holds the lock while it changes Claude Code's settings (#915); the refusal mustn't call it an
        // install or uninstall (#921).
        assert!(ANOTHER_RUN.contains("login"), "{ANOTHER_RUN}");
        assert!(
            !ANOTHER_RUN.contains("install or uninstall is running"),
            "{ANOTHER_RUN}"
        );
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        let login = InstallLock::take(&sandbox.paths).unwrap();

        let installed = install_with(&sandbox, &manager, "https://other.test", false).0;
        let uninstalled = uninstall(
            &sandbox.paths,
            &manager,
            &FakeKeyring::new(),
            &mut Vec::new(),
        );

        for refused in [installed.unwrap_err(), uninstalled.unwrap_err()] {
            assert!(refused.message.contains(ANOTHER_RUN), "{refused}");
            assert_ne!(refused.code, 0);
        }
        drop(login);
        let (running, status) = status_of(&sandbox, &manager);
        assert!(running);
        assert!(status.contains("warden: https://warden.test\n"), "{status}");
    }

    #[test]
    fn an_install_after_an_uninstall_after_an_install_succeeds() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        uninstall(
            &sandbox.paths,
            &manager,
            &FakeKeyring::new(),
            &mut Vec::new(),
        )
        .unwrap();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
    }

    #[test]
    fn uninstall_that_cannot_take_the_lock_still_removes_everything() {
        // Not another run holding it: a lock it can't take at all (here a folder where the lock file goes).
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        std::fs::create_dir(sandbox.paths.lock_file()).unwrap();
        uninstall(
            &sandbox.paths,
            &manager,
            &FakeKeyring::new(),
            &mut Vec::new(),
        )
        .unwrap();
        assert_eq!(manager.calls()[2..], ["deactivate", "forget"]);
        assert_eq!(
            entries(&sandbox.paths),
            [
                ".config",
                ".config/systemd",
                ".config/systemd/user",
                ".local",
                ".local/state"
            ]
        );
    }

    #[test]
    fn uninstall_with_nothing_installed_says_so_and_succeeds() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        let keyring = FakeKeyring::new();
        let mut out = Vec::new();
        uninstall(&sandbox.paths, &manager, &keyring, &mut out).unwrap();
        let out = String::from_utf8(out).unwrap();
        assert!(out.contains("nothing to remove"), "{out}");
        assert!(keyring.calls().is_empty());
        assert!(!manager.calls().contains(&"deactivate"));
        assert_eq!(entries(&sandbox.paths), Vec::<String>::new());
    }

    /// Claude Code's settings holding `text`, then Guard Local's hook added by a login.
    fn settings_with_hook(sandbox: &Sandbox, text: &str) {
        std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
        std::fs::write(sandbox.paths.claude_settings(), text).unwrap();
        crate::claude_settings::add(&sandbox.paths.default_claude_folder(), Path::new(EXE))
            .unwrap();
    }

    fn settings_of(sandbox: &Sandbox) -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap())
            .unwrap()
    }

    fn uninstall_out(sandbox: &Sandbox, manager: &FakeManager) -> String {
        let mut out = Vec::new();
        uninstall(&sandbox.paths, manager, &FakeKeyring::new(), &mut out).unwrap();
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn uninstall_takes_out_guard_locals_hook_keeping_the_rest_of_claude_codes_settings() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        let other_tool = serde_json::json!({ "matcher": "Bash", "hooks": [{ "type": "command", "command": "audit" }] });
        let kept = serde_json::json!({
            "permissions": { "allow": ["Bash(ls:*)"] },
            "hooks": { "PostToolUse": [other_tool] }
        });
        settings_with_hook(&sandbox, &kept.to_string());

        let out = uninstall_out(&sandbox, &manager);

        assert_eq!(settings_of(&sandbox), kept);
        assert!(out.contains("Removed Guard Local's user service"), "{out}");
        assert!(
            out.contains(&format!(
                "Removed Guard Local's hook from Claude Code's settings ({}).",
                sandbox.paths.claude_settings().display()
            )),
            "{out}"
        );
    }

    #[test]
    fn uninstall_takes_out_guard_locals_base_url_keeping_the_rest_and_says_so_beside_the_hook() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        let ours = safeagents::base_url();
        settings_with_hook(
            &sandbox,
            &serde_json::json!({ "model": "opus", "env": { "ANTHROPIC_BASE_URL": ours, "OTHER": "1" } })
                .to_string(),
        );

        let out = uninstall_out(&sandbox, &manager);

        assert_eq!(
            settings_of(&sandbox),
            serde_json::json!({ "model": "opus", "env": { "OTHER": "1" } })
        );
        let file = sandbox.paths.claude_settings().display().to_string();
        assert!(
            out.contains(&format!(
                "Removed Guard Local's hook from Claude Code's settings ({file}).\n\
                 Removed Guard Local's ANTHROPIC_BASE_URL from Claude Code's settings ({file}).\n"
            )),
            "{out}"
        );
    }

    #[test]
    fn uninstall_takes_the_hook_and_the_base_url_out_of_the_routed_folder_and_leaves_the_default() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        let ours = serde_json::json!({ "model": "opus", "env": { "ANTHROPIC_BASE_URL": safeagents::base_url() } });
        settings_with_hook(&sandbox, &ours.to_string());
        let default_before = settings_of(&sandbox);
        let work = sandbox.paths.root().join(".claude-work");
        let folder = sandbox.paths.claude_folder(Some(&work));
        std::fs::create_dir_all(&work).unwrap();
        std::fs::write(folder.settings(), ours.to_string()).unwrap();
        claude_settings::add(&folder, Path::new(EXE)).unwrap();
        write_device(&sandbox, "company");
        route(&sandbox, &work);

        let out = uninstall_out(&sandbox, &manager);

        let routed: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(folder.settings()).unwrap()).unwrap();
        assert_eq!(routed, serde_json::json!({ "model": "opus" }));
        assert_eq!(settings_of(&sandbox), default_before);
        let file = folder.settings().display().to_string();
        assert!(
            out.contains(&format!(
                "Removed Guard Local's hook from Claude Code's settings ({file}).\n\
                 Removed Guard Local's ANTHROPIC_BASE_URL from Claude Code's settings ({file}).\n"
            )),
            "{out}"
        );
    }

    #[test]
    fn uninstall_with_a_device_json_it_cannot_read_leaves_every_settings_file_and_says_where_to_look()
     {
        // #930 review: the default folder may not be the one login routed, so it isn't touched either.
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        let ours = serde_json::json!({ "env": { "ANTHROPIC_BASE_URL": safeagents::base_url() } });
        settings_with_hook(&sandbox, &ours.to_string());
        let default_before = settings_of(&sandbox);
        std::fs::write(sandbox.paths.device_file(), "not json").unwrap();

        let out = uninstall_out(&sandbox, &manager);

        assert_eq!(settings_of(&sandbox), default_before);
        let file = sandbox.paths.claude_settings().display().to_string();
        assert!(
            out.contains(&format!(
                "Left Claude Code's settings as they are: Guard Local can't tell which settings folder login \
                 routed ({}",
                sandbox.paths.device_file().display()
            )),
            "{out}"
        );
        assert!(
            out.contains(&format!(
                "Its hook, its ANTHROPIC_BASE_URL and its trace variables may still be in {file}, or in \
                 settings.json in the CLAUDE_CONFIG_DIR `guard-local login` ran with: take them out of that file by \
                 hand.\n"
            )),
            "{out}"
        );
        assert!(!out.contains("Removed Guard Local's hook"), "{out}");
    }

    #[test]
    fn uninstall_takes_out_guard_locals_base_url_with_a_trailing_slash_keeping_the_rest() {
        // #985: the same URL as Guard Local's, spelled with a `/`.
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        settings_with_hook(
            &sandbox,
            &serde_json::json!({
                "model": "opus",
                "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:8899/", "OTHER": "1" }
            })
            .to_string(),
        );

        let out = uninstall_out(&sandbox, &manager);

        assert_eq!(
            settings_of(&sandbox),
            serde_json::json!({ "model": "opus", "env": { "OTHER": "1" } })
        );
        assert!(
            out.contains("Removed Guard Local's ANTHROPIC_BASE_URL"),
            "{out}"
        );
    }

    #[test]
    fn uninstall_takes_the_base_url_out_again_once_the_service_has_stopped() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        settings_with_hook(&sandbox, r#"{"model":"opus"}"#);
        // The supervisor's re-check, between the first take-out and the service's stop.
        let paths = sandbox.paths.clone();
        manager.during_deactivate(move || {
            claude_settings::add_base_url(&paths.default_claude_folder()).unwrap();
        });

        let out = uninstall_out(&sandbox, &manager);

        assert_eq!(
            settings_of(&sandbox),
            serde_json::json!({ "model": "opus" })
        );
        assert!(
            out.contains("Removed Guard Local's ANTHROPIC_BASE_URL"),
            "{out}"
        );
    }

    #[test]
    fn uninstall_leaves_another_base_url_and_says_nothing_of_it() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        let theirs = r#"{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:8787"}}"#;
        std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
        std::fs::write(sandbox.paths.claude_settings(), theirs).unwrap();

        let out = uninstall_out(&sandbox, &manager);

        assert_eq!(
            std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
            theirs
        );
        assert!(!out.contains("ANTHROPIC_BASE_URL"), "{out}");
    }

    #[test]
    fn uninstall_with_only_guard_locals_hook_left_removes_it_rather_than_nothing_to_remove() {
        let sandbox = sandbox();
        settings_with_hook(&sandbox, "{}");

        let out = uninstall_out(&sandbox, &FakeManager::new());

        assert!(!out.contains("nothing to remove"), "{out}");
        assert!(out.contains("Removed Guard Local's hook"), "{out}");
        assert!(!out.contains("user service"), "{out}");
        // The file stays, without the hooks it held only for Guard Local.
        assert_eq!(settings_of(&sandbox), serde_json::json!({}));
    }

    #[test]
    fn uninstall_that_fails_partway_still_takes_out_guard_locals_hook_and_says_so() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        settings_with_hook(&sandbox, r#"{"model":"opus"}"#);
        // A folder where the unit goes: removing it as a file fails, even as root.
        std::fs::remove_file(sandbox.paths.systemd_unit()).unwrap();
        std::fs::create_dir(sandbox.paths.systemd_unit()).unwrap();

        let failure = uninstall(
            &sandbox.paths,
            &manager,
            &FakeKeyring::new(),
            &mut Vec::new(),
        )
        .unwrap_err();

        assert_eq!(
            settings_of(&sandbox),
            serde_json::json!({ "model": "opus" })
        );
        assert!(
            failure.message.contains(&format!(
                ". Removed Guard Local's hook from Claude Code's settings ({}).",
                sandbox.paths.claude_settings().display()
            )),
            "{failure}"
        );
    }

    #[test]
    fn uninstall_leaves_a_settings_file_that_is_not_a_json_object_and_says_so() {
        for installed in [true, false] {
            let sandbox = sandbox();
            let manager = FakeManager::new();
            if installed {
                install_with(&sandbox, &manager, "https://warden.test", false)
                    .0
                    .unwrap();
            }
            std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
            std::fs::write(sandbox.paths.claude_settings(), "{ \"hooks\": ").unwrap();

            let out = uninstall_out(&sandbox, &manager);

            assert_eq!(
                std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
                "{ \"hooks\": "
            );
            let line = out.lines().last().unwrap();
            assert!(
                line.starts_with("Left Claude Code's settings as they are"),
                "{installed}: {out}"
            );
            assert!(line.contains("settings.json"), "{installed}: {out}");
        }
    }

    #[test]
    fn uninstall_that_cannot_change_the_settings_file_names_the_hook_and_the_base_url_in_one_line()
    {
        // #925 review: one failure for both, said once, naming each thing that may still be there.
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
        std::fs::write(sandbox.paths.claude_settings(), "{ \"hooks\": ").unwrap();

        let out = uninstall_out(&sandbox, &manager);

        let left: Vec<&str> = out
            .lines()
            .filter(|line| line.starts_with("Left Claude Code's settings"))
            .collect();
        assert_eq!(left.len(), 1, "{out}");
        assert!(
            left[0].starts_with(
                "Left Claude Code's settings as they are, so Guard Local's hook, its ANTHROPIC_BASE_URL and its \
                 trace variables may still be there: "
            ),
            "{out}"
        );
    }

    /// Guard Local's trace variables as `env` entries, beside `others`.
    fn env_with_traces(others: serde_json::Value) -> serde_json::Value {
        let mut env = others.as_object().cloned().unwrap_or_default();
        for (name, value) in claude_settings::trace_variables() {
            env.insert(name.to_owned(), value.into());
        }
        serde_json::Value::Object(env)
    }

    #[test]
    fn uninstall_takes_out_guard_locals_trace_variables_keeping_the_developers_and_says_so_beside_the_rest()
     {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        let env = env_with_traces(
            serde_json::json!({ "ANTHROPIC_BASE_URL": safeagents::base_url(), "OTEL_LOG_USER_PROMPTS": "0" }),
        );
        settings_with_hook(
            &sandbox,
            &serde_json::json!({ "model": "opus", "env": env }).to_string(),
        );

        let out = uninstall_out(&sandbox, &manager);

        // A developer setting that sends nothing of its own needs no switch on: both come out with the rest (#1109).
        assert_eq!(
            settings_of(&sandbox),
            serde_json::json!({ "model": "opus", "env": { "OTEL_LOG_USER_PROMPTS": "0" } })
        );
        let file = sandbox.paths.claude_settings().display().to_string();
        assert!(
            out.contains(&format!(
                "Removed Guard Local's hook from Claude Code's settings ({file}).\n\
                 Removed Guard Local's ANTHROPIC_BASE_URL from Claude Code's settings ({file}).\n\
                 Removed Guard Local's trace variables from Claude Code's settings ({file}).\n"
            )),
            "{out}"
        );
    }

    #[test]
    fn uninstall_takes_the_trace_variables_out_again_once_the_service_has_stopped() {
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        settings_with_hook(&sandbox, r#"{"model":"opus"}"#);
        // The supervisor's re-check, between the first take-out and the service's stop.
        let paths = sandbox.paths.clone();
        manager.during_deactivate(move || {
            claude_settings::add_trace_variables(&paths.default_claude_folder()).unwrap();
        });

        let out = uninstall_out(&sandbox, &manager);

        assert_eq!(
            settings_of(&sandbox),
            serde_json::json!({ "model": "opus" })
        );
        assert!(
            out.contains("Removed Guard Local's trace variables from Claude Code's settings ("),
            "{out}"
        );
    }

    #[test]
    fn uninstall_that_cannot_take_out_only_the_trace_variables_names_them_in_its_line() {
        use std::os::unix::fs::PermissionsExt;
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
        let text = serde_json::json!({ "env": env_with_traces(serde_json::json!({})) }).to_string();
        std::fs::write(sandbox.paths.claude_settings(), &text).unwrap();
        let file = sandbox.paths.claude_settings();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o444)).unwrap();

        let out = uninstall_out(&sandbox, &manager);

        assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        let left: Vec<&str> = out
            .lines()
            .filter(|line| line.starts_with("Left Claude Code's settings"))
            .collect();
        assert_eq!(left.len(), 1, "{out}");
        assert!(
            left[0].starts_with(
                "Left Claude Code's settings as they are, so Guard Local's trace variables may still be there: "
            ) && left[0].ends_with("isn't writable by its owner (mode 444)."),
            "{out}"
        );
    }

    #[test]
    fn uninstall_with_an_empty_settings_file_finds_nothing_to_take_out_and_says_nothing_of_it() {
        // #921: an empty file is no settings, not one "left as it is" because it isn't JSON.
        let sandbox = sandbox();
        let manager = FakeManager::new();
        install_with(&sandbox, &manager, "https://warden.test", false)
            .0
            .unwrap();
        std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
        std::fs::write(sandbox.paths.claude_settings(), "").unwrap();

        let out = uninstall_out(&sandbox, &manager);

        assert_eq!(
            std::fs::read(sandbox.paths.claude_settings()).unwrap(),
            Vec::<u8>::new()
        );
        assert!(!out.contains("Left Claude Code's settings"), "{out}");
        assert!(!out.contains("isn't JSON"), "{out}");
        assert!(out.contains("Removed Guard Local's user service"), "{out}");
    }
}
