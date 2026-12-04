//! `guard-local login`: links this laptop to the person's Team with a device code (RFC 8628, ADR 0010). It checks
//! every precondition before it asks Warden for anything, prints the page and the code for the person to approve,
//! polls until they do, keeps the Device token in the OS keyring and writes `device.json`, which never holds it.

use std::ffi::OsStr;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::claude_settings::{self, NotAdded};
use crate::commands::{Failure, hook_line};
use crate::config;
use crate::device_api::{
    DeviceApiError, DeviceCodePollBody, DeviceCodeStartBody, DeviceCodeStartBodyReplacesDeviceId,
    DeviceCodeStartBodyTeam, DeviceCodeStarted, DeviceKind, DeviceLink, DeviceTokenIssued,
};
use crate::device_client::{DeviceClient, Reply, RequestError};
use crate::device_file::{LinkedDevice, kind_name};
use crate::lock::{InstallLock, LockError, RUNNING};
use crate::model_path;
use crate::origin::Origin;
use crate::paths::{ClaudeFolder, Paths};
use crate::token_store::TokenStore;

/// Where a device-code login starts.
pub const START_PATH: &str = "/api/v1/device-codes";
/// Where it polls for the Device token.
pub const POLL_PATH: &str = "/api/v1/device-codes/token";
/// The page on Warden where the person approves the code (#797 serves it).
pub const APPROVE_PATH: &str = "/device";
/// The question, in GLOSSARY's words.
pub const KIND_QUESTION: &str = "Is this a Company device or a Personal device?";
/// What a `slow_down` adds to the interval (RFC 8628 §3.5).
const SLOW_DOWN_STEP: u64 = 5;
/// Said when the token may have been issued but this laptop didn't keep it.
const REGISTERED: &str = "A Device may have been registered on Warden for this laptop";

/// The time, as the poll loop reads and spends it, so a test can run a 10-minute login without waiting.
pub trait Clock {
    /// Time since some fixed start.
    fn now(&self) -> Duration;
    fn sleep(&self, wait: Duration);
}

/// The laptop's own clock.
pub struct SystemClock {
    start: Instant,
}

impl SystemClock {
    pub fn new() -> SystemClock {
        SystemClock {
            start: Instant::now(),
        }
    }
}

impl Default for SystemClock {
    fn default() -> SystemClock {
        SystemClock::new()
    }
}

impl Clock for SystemClock {
    fn now(&self) -> Duration {
        self.start.elapsed()
    }

    fn sleep(&self, wait: Duration) {
        std::thread::sleep(wait);
    }
}

/// What the person gave `login`.
pub struct Request<'a> {
    pub team: Option<&'a str>,
    pub kind: Option<&'a str>,
    /// The laptop user, `USER` (what Claude Code's hook sends as `X-Warden-Developer`), or `None` when it's unset.
    /// Sent with the start when it's set and not empty, so Warden links this laptop user's sessions to the person
    /// who approves the login (#804); shown to the person, never kept.
    pub user_name: Option<&'a str>,
    /// The shell's `ANTHROPIC_BASE_URL`, or `None` when it's unset, as the raw value, so one that isn't valid UTF-8
    /// still counts as set (#964). Only its origin is kept, in `device.json`: while there's one, Claude Code's model
    /// calls stay out of SafeAgents (`model_path`).
    pub shell_base_url: Option<&'a OsStr>,
    /// The shell's `CLAUDE_CONFIG_DIR`, or `None` when it's unset, as the raw value: the Claude Code settings folder
    /// this login routes (#930). Unset or empty routes the default, `<root>/.claude`; a relative one is refused.
    pub claude_config_dir: Option<&'a OsStr>,
    pub as_root: bool,
    /// The terminal to ask the kind on; `None` when stdin isn't one.
    pub terminal: Option<&'a mut dyn BufRead>,
    /// The running binary, which Claude Code's hook runs as `<binary> hook`.
    pub binary: &'a Path,
}

/// `company` or `personal`, or `c` or `p`, in any case.
fn parse_kind(given: &str) -> Option<DeviceKind> {
    match given.trim().to_ascii_lowercase().as_str() {
        "company" | "c" => Some(DeviceKind::Company),
        "personal" | "p" => Some(DeviceKind::Personal),
        _ => None,
    }
}

/// Asks the kind on the terminal until it gets one.
pub fn ask_kind(input: &mut dyn BufRead, out: &mut dyn Write) -> Result<DeviceKind, Failure> {
    loop {
        let _ = write!(out, "{KIND_QUESTION} [company/personal] ");
        let _ = out.flush();
        let mut answer = String::new();
        let read = input
            .read_line(&mut answer)
            .map_err(|error| Failure::new(format!("couldn't read the answer: {error}")))?;
        if read == 0 {
            let _ = writeln!(out);
            return Err(Failure::new(format!(
                "no answer to \"{KIND_QUESTION}\": run `guard-local login` again, with --kind company or --kind \
                 personal"
            )));
        }
        if let Some(kind) = parse_kind(&answer) {
            return Ok(kind);
        }
        let _ = writeln!(out, "Answer company or personal.");
    }
}

/// Checks every precondition, then links this laptop: starts a device code, prints where to approve it, polls
/// until it's approved, keeps the token in `keyring` and writes `device.json`.
pub fn login(
    paths: &Paths,
    request: Request,
    client: &DeviceClient,
    keyring: &dyn TokenStore,
    clock: &dyn Clock,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> Result<(), Failure> {
    // Every precondition first, so a login that can't finish never starts a code.
    if request.as_root {
        return Err(Failure::new(
            "guard-local login runs as your own user, not as root: run it again without sudo. (The Device token \
             belongs in your own keyring.)",
        ));
    }
    let warden = config::load_or_not_set_up(paths)
        .map_err(|unusable| Failure::new(unusable.message()))?
        .warden_url;
    let team = team_of(request.team)?;
    let flag = match request.kind {
        Some(given) => Some(parse_kind(given).ok_or_else(|| {
            Failure::new(format!(
                "--kind takes company or personal, not {given:?}: {KIND_QUESTION}"
            ))
        })?),
        None => None,
    };
    if flag.is_none() && request.terminal.is_none() {
        return Err(Failure::new(format!(
            "{KIND_QUESTION} There's no terminal to ask on: say which with --kind company or --kind personal."
        )));
    }
    let claude_config_dir = routed_dir(request.claude_config_dir)?;
    // Before the question, so the person isn't asked anything for a login that can't keep its token.
    keyring.check(&warden).map_err(|why| {
        Failure::new(format!(
            "Guard Local keeps the Device token in the OS keyring, and the keyring doesn't answer ({why}). Unlock \
             it, or start a Secret Service like GNOME Keyring, then run `guard-local login` again."
        ))
    })?;
    let kind = match (flag, request.terminal) {
        (Some(kind), _) => kind,
        (None, Some(terminal)) => ask_kind(terminal, out)?,
        (None, None) => unreachable!("refused above"),
    };

    // An empty USER names no laptop user, as an empty `X-Warden-Developer` names no developer.
    let user_name = request.user_name.filter(|user| !user.is_empty());
    let mut body = DeviceCodeStartBody {
        kind,
        team: team.clone(),
        user_name: user_name.map(str::to_owned),
        replaces_device_id: earlier_device(paths, &team),
    };
    // A Warden from before #804 takes it only without the laptop user, and its issue has no `link` to print; one from
    // before #875, only without the earlier Device.
    let started = start(&warden, &mut body, client)?;
    let _ = writeln!(
        out,
        "Open {warden}{APPROVE_PATH} in your browser, signed in to Warden, and enter the code {}. It works for {}.",
        *started.user_code,
        lasting(started.expires_in.get())
    );
    let _ = out.flush();

    let issued = poll(&warden, &started, client, clock, err)?;
    keyring
        .save(&warden, &issued.device_token)
        .map_err(|why| {
            Failure::new(format!(
                "Warden issued this laptop a Device token, but Guard Local couldn't keep it in the OS keyring \
                 ({why}). {REGISTERED}, without its token here: run `guard-local login` again once the keyring \
                 answers."
            ))
        })?;
    // The folder an earlier login routed, read before this one's device.json replaces it.
    let earlier_folder = LinkedDevice::load(paths)
        .ok()
        .flatten()
        .map(|earlier| earlier.claude_folder(paths));
    let linked = LinkedDevice {
        device_id: issued.device_id.to_string(),
        kind,
        team: team.to_string(),
        shell_base_url: model_path::shell_base_url(request.shell_base_url),
        claude_config_dir,
    };
    if let Err(error) = linked.save(paths) {
        // The new token has replaced the old one in the keyring, so an older device.json would say linked with a
        // token that's gone: take out both, and `status` says `linked: no`.
        let _ = keyring.delete(&warden);
        let _ = std::fs::remove_file(paths.device_file());
        return Err(Failure::new(format!(
            "couldn't write {}: {error}. {REGISTERED}, but this laptop isn't linked: run `guard-local login` \
             again.",
            paths.device_file().display()
        )));
    }
    let _ = writeln!(
        out,
        "Linked: this laptop is a {} device in your Team.",
        kind_name(kind)
    );
    if let Some(line) = link_line(issued.link, user_name) {
        let _ = writeln!(out, "{line}");
    }
    let folder = linked.claude_folder(paths);
    let routing = Routing {
        folder: &folder,
        earlier: earlier_folder.as_ref(),
    };
    for line in wire_hook(paths, routing, body.user_name.is_some(), request.binary) {
        let _ = writeln!(out, "{line}");
    }
    // The service adds the base URL itself (it never sees this shell), so only a shell one is said here.
    let in_shell = linked
        .shell_base_url
        .clone()
        .map(|origin| model_path::Reason::InShell { origin });
    if let Some(set) = in_shell.as_ref().and_then(model_path::Reason::base_url_set) {
        let _ = writeln!(
            out,
            "Claude Code's model calls won't go through SafeAgents: {set}. Unset it and run guard-local login \
             again to put SafeAgents in the path."
        );
    }
    Ok(())
}

/// How long a login waits for the install lock before it leaves Claude Code's settings alone: longer than the service
/// holds it to write its base URL, far shorter than an install or uninstall holds it.
const HOOK_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(1);

/// The `CLAUDE_CONFIG_DIR` login's shell had, as the folder to keep in `device.json`: `None` (the default) when it's
/// unset or empty. A relative one is refused, as Claude Code would read it from whatever folder it starts in; so is one
/// that isn't valid UTF-8, which `device.json` can't hold.
fn routed_dir(given: Option<&OsStr>) -> Result<Option<PathBuf>, Failure> {
    let Some(given) = given.filter(|given| !given.is_empty()) else {
        return Ok(None);
    };
    let Some(text) = given.to_str() else {
        return Err(Failure::new(format!(
            "CLAUDE_CONFIG_DIR ({}) isn't valid UTF-8, so Guard Local can't keep it: set it to an absolute path \
             in UTF-8 and run `guard-local login` again.",
            given.to_string_lossy()
        )));
    };
    if !Path::new(text).is_absolute() {
        return Err(Failure::new(format!(
            "CLAUDE_CONFIG_DIR is {text:?}, not an absolute path, so Claude Code would read it from whatever folder \
             it starts in: set it to an absolute path (a quoted ~ isn't expanded) and run `guard-local login` again."
        )));
    }
    Ok(Some(PathBuf::from(text)))
}

/// The Claude Code settings folder this login routes, and the one an earlier login routed, if any.
struct Routing<'a> {
    folder: &'a ClaudeFolder,
    earlier: Option<&'a ClaudeFolder>,
}

/// Takes Guard Local's hook and its `ANTHROPIC_BASE_URL` out of the folder an earlier login routed, when this login
/// routes another, so only one folder is ever routed; says what it did, naming the file. Nothing when it's the same
/// folder, or the file held neither.
fn leave_earlier_folder(routing: &Routing, another_run: bool) -> Option<String> {
    let earlier = routing
        .earlier
        .filter(|earlier| earlier.settings() != routing.folder.settings())?;
    let file = earlier.settings();
    let taken = if another_run {
        Err(RUNNING.to_owned())
    } else {
        match (
            claude_settings::remove(earlier),
            claude_settings::remove_base_url(earlier),
        ) {
            (Ok(hook), Ok(base_url)) => Ok(hook || base_url),
            (Err(why), _) | (_, Err(why)) => Err(why),
        }
    };
    match taken {
        Ok(true) => Some(format!(
            "Took Guard Local's hook and its ANTHROPIC_BASE_URL out of {}, the settings an earlier login routed.",
            file.display()
        )),
        Ok(false) => None,
        Err(why) => Some(format!(
            "Left {}, the settings an earlier login routed, as it is, so Guard Local's hook and its \
             ANTHROPIC_BASE_URL may still be there: {why}.",
            file.display()
        )),
    }
}

/// Adds Claude Code's hook to the routed folder's settings when Warden took the laptop user with the start (a Device
/// whose events it can store under its person), and otherwise takes out the one an earlier login added; says which,
/// ending with whether Claude Code's events go through Guard Local. First it takes Guard Local out of the folder an
/// earlier login routed, when that's another. The laptop stays linked either way.
fn wire_hook(paths: &Paths, routing: Routing, with_user: bool, binary: &Path) -> Vec<String> {
    // Held while it rewrites the file, as an install or uninstall holds it, so an uninstall taking the hook out
    // can't run at the same time and lose this change, or have this one lose its. A lock it can't take at all
    // (no `flock` here) doesn't stop it, as it doesn't stop an uninstall. It waits out the service's moment of holding
    // it while it writes Claude Code's base URL (#925); an install or uninstall holds it for longer.
    let lock = InstallLock::take_waiting(paths, HOOK_LOCK_WAIT);
    let another_run = matches!(lock, Err(LockError::AnotherRun));
    let mut lines: Vec<String> = leave_earlier_folder(&routing, another_run)
        .into_iter()
        .collect();
    let folder = routing.folder;
    if !with_user {
        let removed = if another_run {
            Err(RUNNING.to_owned())
        } else {
            claude_settings::remove(folder)
        };
        lines.extend(hook_line(folder, removed));
        lines.push(
            "Claude Code's events aren't sent through Guard Local: Warden doesn't know this laptop's user name. \
             To send them, set USER and run `guard-local login` again."
                .to_owned(),
        );
        return lines;
    }
    let not_added =
        "Claude Code's events aren't sent through Guard Local: its hook wasn't added, as";
    let line = if another_run {
        format!("{not_added} {RUNNING}. Once it's finished, run `guard-local login` again.")
    } else {
        match claude_settings::add(folder, binary) {
            Ok(()) => format!(
                "Claude Code's events now go to Warden through Guard Local (in {}).",
                folder.settings().display()
            ),
            Err(NotAdded::File(why)) => {
                format!("{not_added} {why}. Fix the file, then run `guard-local login` again.")
            }
            Err(NotAdded::Binary(why)) => format!("{not_added} {why}."),
            Err(NotAdded::Busy(why)) => {
                format!("{not_added} {why}. Run `guard-local login` again.")
            }
        }
    };
    lines.push(line);
    lines
}

/// What the issue did with the laptop user's link (#804), in the person's words; nothing for an answer with no
/// `link` (an older Warden), or a link Warden can't have made without the user name this laptop didn't send.
fn link_line(link: Option<DeviceLink>, user_name: Option<&str>) -> Option<String> {
    match (link?, user_name) {
        (DeviceLink::Verified, Some(user)) => Some(format!(
            "Your sessions from laptop user {user} are linked to you."
        )),
        (DeviceLink::Pending, Some(user)) => Some(format!(
            "Someone else in your Team has already linked laptop user {user}, so your sessions aren't linked to \
             you yet. An Admin can confirm it's yours on People."
        )),
        (DeviceLink::None, Some(_)) => Some(
            "Your sessions aren't linked to you by laptop user name (no USER was set, or this Warden doesn't link \
             them)."
                .to_owned(),
        ),
        (DeviceLink::None, None) => Some(
            "USER isn't set, so your sessions aren't linked to you by laptop user name.".to_owned(),
        ),
        (DeviceLink::Verified | DeviceLink::Pending, None) => None,
    }
}

/// The Device this laptop had in `team`, from `device.json`, for Warden to replace with the new one (#875): one laptop
/// is one Device. None when there's no `device.json`, it can't be read, it names another Team, or its id isn't a UUID;
/// the login then goes on without it.
fn earlier_device(
    paths: &Paths,
    team: &DeviceCodeStartBodyTeam,
) -> Option<DeviceCodeStartBodyReplacesDeviceId> {
    let linked = LinkedDevice::load(paths).ok().flatten()?;
    if linked.team != **team {
        return None;
    }
    DeviceCodeStartBodyReplacesDeviceId::try_from(linked.device_id).ok()
}

fn team_of(given: Option<&str>) -> Result<DeviceCodeStartBodyTeam, Failure> {
    let given = given.ok_or_else(|| {
        Failure::new(
            "--team is missing: run `guard-local login --team <Team id>` with your Team's id.",
        )
    })?;
    DeviceCodeStartBodyTeam::try_from(given).map_err(|_| {
        Failure::new(format!(
            "--team {given:?} isn't a Team id: it's 1 to 128 letters, digits, `_` or `-`."
        ))
    })
}

/// `10 minutes`, or `90 seconds` when it isn't whole minutes.
fn lasting(seconds: u64) -> String {
    match (seconds / 60, seconds % 60) {
        (1, 0) => "1 minute".to_owned(),
        (minutes, 0) => format!("{minutes} minutes"),
        _ => format!("{seconds} seconds"),
    }
}

/// The reply's body as a `DeviceApiError`, when it is one.
fn api_error(reply: &Reply) -> Option<DeviceApiError> {
    serde_json::from_slice(&reply.body).ok()
}

/// Whether the reply is a `DeviceApiError` with this `code`.
fn has_code(reply: &Reply, code: &str) -> bool {
    api_error(reply).is_some_and(|error| error.code.as_deref() == Some(code))
}

/// Takes out of `body` each optional field a 400's words name, and says whether it took any. A Warden from before a
/// field reads the start body strictly, and its refusal names the fields it doesn't know.
fn drop_refused_fields(reply: &Reply, body: &mut DeviceCodeStartBody) -> bool {
    let Some(words) = api_error(reply).map(|error| error.error.to_string()) else {
        return false;
    };
    let mut dropped = false;
    if body.user_name.is_some() && words.contains("user_name") {
        body.user_name = None;
        dropped = true;
    }
    if body.replaces_device_id.is_some() && words.contains("replaces_device_id") {
        body.replaces_device_id = None;
        dropped = true;
    }
    dropped
}

/// Starts a device code, or says why Warden didn't. A Warden from before #804 refuses `user_name`, and one from before
/// #875 `replaces_device_id`, with a 400 naming it: it's asked once more without each field named, taken out of
/// `body`, and the login goes on with no link, or adding a Device beside the earlier one.
fn start(
    warden: &Origin,
    body: &mut DeviceCodeStartBody,
    client: &DeviceClient,
) -> Result<DeviceCodeStarted, Failure> {
    let ask = |body: &DeviceCodeStartBody| {
        client
            .post(warden, START_PATH, body)
            .map_err(|why| Failure::new(format!("couldn't start the login: {why}")))
    };
    let mut reply = ask(body)?;
    if reply.status == 400 && drop_refused_fields(&reply, body) {
        reply = ask(body)?;
    }
    match reply.status {
        201 => serde_json::from_slice(&reply.body).map_err(|_| {
            Failure::new(format!(
                "Warden answered {} to starting the login, with a body Guard Local doesn't read.",
                reply.status_line()
            ))
        }),
        404 if has_code(&reply, "no_such_team") => Err(Failure::new(format!(
            "Warden has no Team `{}`: check `--team`.",
            *body.team
        ))),
        429 => Err(Failure::new(match reply.retry_after {
            Some(seconds) => {
                format!("Warden is turning away logins for now: try again in {seconds} seconds.")
            }
            None => "Warden is turning away logins for now: try again later.".to_owned(),
        })),
        400 => Err(Failure::new(match api_error(&reply) {
            Some(error) => format!("Warden refused the login: {}", *error.error),
            None => format!("Warden refused the login ({}).", reply.status_line()),
        })),
        _ => Err(Failure::new(format!(
            "Warden answered {} to starting the login.",
            reply.status_line()
        ))),
    }
}

/// The issued Device, read without its `link` first: Warden made the Device before answering, so a `link` this build
/// doesn't know (a newer Warden's) reads as none rather than losing the token.
fn issued_from(body: &[u8]) -> Option<DeviceTokenIssued> {
    let mut answer: serde_json::Value = serde_json::from_slice(body).ok()?;
    let link = answer.as_object_mut()?.remove("link");
    let mut issued: DeviceTokenIssued = serde_json::from_value(answer).ok()?;
    issued.link = link.and_then(|link| serde_json::from_value(link).ok());
    Some(issued)
}

/// Polls until the code is approved, and returns the Device it issued. Each wait is the interval, or the
/// `Retry-After` of a 429; a `slow_down` adds 5 seconds to the interval. No answer, or a 5xx, is tried again at the
/// interval, said once on `err`.
fn poll(
    warden: &Origin,
    started: &DeviceCodeStarted,
    client: &DeviceClient,
    clock: &dyn Clock,
    err: &mut dyn Write,
) -> Result<DeviceTokenIssued, Failure> {
    let expired = || {
        Failure::new(
            "the code expired or was used before this laptop was approved: run `guard-local login` again.",
        )
    };
    let deadline = clock.now() + Duration::from_secs(started.expires_in.get());
    let body = DeviceCodePollBody {
        device_code: started.device_code.to_string(),
    };
    let mut interval = started.interval.get();
    let mut wait = interval;
    let mut told = false;
    loop {
        clock.sleep(Duration::from_secs(wait));
        if clock.now() >= deadline {
            return Err(expired());
        }
        wait = interval;
        let trouble = match client.post(warden, POLL_PATH, &body) {
            Err(RequestError::Redirects(why)) => return Err(Failure::new(why)),
            // The token may have been in the lost body, and Warden issues it once: polling again would only say
            // the code is used, as if it had expired.
            Err(RequestError::CutOff(201, why)) => {
                return Err(Failure::new(format!(
                    "{why}. {REGISTERED}, but its token didn't arrive: run `guard-local login` again."
                )));
            }
            Err(why) => why.to_string(),
            Ok(reply) => match reply.status {
                202 => continue,
                201 => {
                    return issued_from(&reply.body).ok_or_else(|| {
                        Failure::new(format!(
                            "Warden answered {} with a body Guard Local doesn't read, so this laptop isn't \
                             linked: run `guard-local login` again.",
                            reply.status_line()
                        ))
                    });
                }
                404 if has_code(&reply, "no_such_code") => {
                    return Err(expired());
                }
                // The approver's Laptop profile was taken away before the poll (#870): logging in again won't help
                // until they have one, which Warden's words say how to get.
                403 if has_code(&reply, "no_laptop_profile") => {
                    let words = api_error(&reply).map(|error| error.error.to_string());
                    return Err(Failure::new(words.unwrap_or_default()));
                }
                429 => {
                    wait = reply.retry_after.unwrap_or(interval);
                    if has_code(&reply, "slow_down") {
                        interval += SLOW_DOWN_STEP;
                    }
                    continue;
                }
                500..=599 => format!("Warden answered {}", reply.status_line()),
                _ => {
                    return Err(Failure::new(format!(
                        "Warden answered {} while this laptop waited for approval: run `guard-local login` \
                         again.",
                        reply.status_line()
                    )));
                }
            },
        };
        if !told {
            told = true;
            let _ = writeln!(
                err,
                "guard-local: {trouble}; still trying every {interval} seconds until the code expires."
            );
        }
    }
}

#[cfg(test)]
mod tests;
