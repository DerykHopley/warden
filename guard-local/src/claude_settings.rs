//! Claude Code's user settings (`settings.json` in the settings folder `login` routed: `<root>/.claude`, or the
//! `CLAUDE_CONFIG_DIR` login's shell had): `login` adds Guard Local's command hook for each event `guard-local hook`
//! sends to Warden, and `uninstall` takes it out again, keeping everything else in the file. The SafeAgents supervisor
//! writes Guard Local's `env.ANTHROPIC_BASE_URL` here, and takes it out (`model_path`).

use std::fmt;
use std::fs::{self, File, OpenOptions, Permissions};
use std::hash::{BuildHasher, Hasher, RandomState};
use std::io::{self, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use crate::paths::ClaudeFolder;
use crate::safeagents;

type Settings = Map<String, Value>;

/// A settings file Guard Local makes: only the person reads it, like Guard Local's own files.
const NEW_FILE_MODE: u32 = 0o600;

/// The events Guard Local's hook is added for, each with its matcher: `*` for the tool events, none for the rest (as
/// Warden's managed settings write them).
pub const EVENTS: [(&str, Option<&str>); 5] = [
    ("SessionStart", None),
    ("PostToolUse", Some("*")),
    ("PostToolUseFailure", Some("*")),
    ("UserPromptSubmit", None),
    ("SessionEnd", None),
];

/// Seconds Claude Code gives the hook (`guard-local hook` gives up on Warden after 4).
pub const TIMEOUT_SECONDS: u64 = 5;

/// Why `add` left the settings file as it is.
#[derive(Debug, PartialEq, Eq)]
pub enum NotAdded {
    /// The file can't be rewritten as it is: why, naming it. Fixing it and logging in again adds the hook.
    File(String),
    /// Guard Local's own path can't be written as a hook a later login or uninstall would know as its own: why, and
    /// what to do.
    Binary(String),
    /// The file kept changing while Guard Local wrote it (Claude Code, or another tool, writing it too): naming it.
    Busy(String),
}

impl fmt::Display for NotAdded {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            NotAdded::File(why) | NotAdded::Binary(why) | NotAdded::Busy(why) => f.write_str(why),
        }
    }
}

/// How many times a change reads the file, changes it and writes it, before it gives up on a file that keeps
/// changing under it.
const TRIES: usize = 2;

/// Adds Guard Local's hook, running `binary hook`, for each of `EVENTS`, in place of any it added before. `Err` says
/// why the file was left as it is.
pub fn add(folder: &ClaudeFolder, binary: &Path) -> Result<(), NotAdded> {
    add_with(folder, binary, &mut || {})
}

/// `add`, running `before_rename` just before each new file is moved into place: the tests change the file there.
fn add_with(
    folder: &ClaudeFolder,
    binary: &Path,
    before_rename: &mut dyn FnMut(),
) -> Result<(), NotAdded> {
    let hook = hook_for(binary)?;
    update(&folder.settings(), before_rename, |settings| {
        let mut settings = settings.unwrap_or_default();
        take_ours(&mut settings);
        let events = settings
            .entry("hooks")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .expect("read checked hooks is an object");
        for (event, matcher) in EVENTS {
            let mut group = Map::new();
            if let Some(matcher) = matcher {
                group.insert("matcher".to_owned(), matcher.into());
            }
            group.insert("hooks".to_owned(), json!([hook]));
            events
                .entry(event)
                .or_insert_with(|| json!([]))
                .as_array_mut()
                .expect("read checked each event is a list")
                .push(Value::Object(group));
        }
        Ok(Some(settings))
    })
    .map(drop)
}

/// Takes out Guard Local's hook, and says whether there was any. `Err` says why the file was left as it is, naming it.
pub fn remove(folder: &ClaudeFolder) -> Result<bool, String> {
    update(&folder.settings(), &mut || {}, |settings| {
        let Some(mut settings) = settings else {
            return Ok(None);
        };
        if !take_ours(&mut settings) {
            return Ok(None);
        }
        if settings
            .get("hooks")
            .and_then(Value::as_object)
            .is_some_and(Map::is_empty)
        {
            settings.shift_remove("hooks");
        }
        Ok(Some(settings))
    })
    .map_err(|why| why.to_string())
}

/// The variable that sends Claude Code's model calls elsewhere than Anthropic's API.
const BASE_URL: &str = "ANTHROPIC_BASE_URL";

/// The `ANTHROPIC_BASE_URL` in user settings' `env`, whoever set it; `None` when there's none, or an empty one, as an
/// empty one in the shell is none (#950). `Err` says why the file can't be read as Guard Local would change it, naming
/// it.
pub fn base_url(folder: &ClaudeFolder) -> Result<Option<String>, String> {
    let file = folder.settings();
    let (_, settings) = read(&file)?;
    let Some(settings) = settings else {
        return Ok(None);
    };
    Ok(set_base_url(env_of(&file, &settings)?).map(str::to_owned))
}

/// The non-empty `ANTHROPIC_BASE_URL` in `env`, if any.
fn set_base_url(env: Option<&Settings>) -> Option<&str> {
    env.and_then(|env| env.get(BASE_URL))
        .and_then(Value::as_str)
        .filter(|url| !url.is_empty())
}

/// Writes Guard Local's `ANTHROPIC_BASE_URL` (`safeagents::base_url()`) into user settings' `env`, keeping the rest of
/// the file; says whether it wrote it. An empty one is written over, in its place; a base URL already there, Guard
/// Local's or another, is left as it is. `Err` says why the file was left as it is, naming it.
pub fn add_base_url(folder: &ClaudeFolder) -> Result<bool, String> {
    let file = folder.settings();
    let ours = safeagents::base_url();
    update(&file, &mut || {}, |settings| {
        let mut settings = settings.unwrap_or_default();
        let env = env_of(&file, &settings).map_err(NotAdded::File)?;
        if set_base_url(env).is_some() {
            return Ok(None);
        }
        settings
            .entry("env")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .expect("env_of checked env is an object")
            .insert(BASE_URL.to_owned(), ours.clone().into());
        Ok(Some(settings))
    })
    .map_err(|why| why.to_string())
}

/// Takes Guard Local's `ANTHROPIC_BASE_URL` out of user settings, and `env` with it when nothing else is left there;
/// says whether it was there. Guard Local's is any spelling of its own URL (`safeagents::is_base_url`), a trailing `/`
/// included; another base URL, `localhost` or another path say, isn't its to take. `Err` says why the file was left as
/// it is, naming it.
pub fn remove_base_url(folder: &ClaudeFolder) -> Result<bool, String> {
    let file = folder.settings();
    update(&file, &mut || {}, |settings| {
        let Some(mut settings) = settings else {
            return Ok(None);
        };
        let env = env_of(&file, &settings).map_err(NotAdded::File)?;
        if !env
            .and_then(|env| env.get(BASE_URL))
            .and_then(Value::as_str)
            .is_some_and(safeagents::is_base_url)
        {
            return Ok(None);
        }
        let env = settings
            .get_mut("env")
            .and_then(Value::as_object_mut)
            .expect("env_of checked env is an object");
        env.shift_remove(BASE_URL);
        if env.is_empty() {
            settings.shift_remove("env");
        }
        Ok(Some(settings))
    })
    .map_err(|why| why.to_string())
}

/// The variable naming where Claude Code sends its traces: Guard Local knows its trace variables by this one holding
/// its relay's address, so a developer's own `CLAUDE_CODE_ENABLE_TELEMETRY=1` is never taken out.
const TRACES_ENDPOINT: &str = "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT";

/// The settings key naming a developer's own command for OpenTelemetry headers.
const HEADERS_HELPER: &str = "otelHeadersHelper";

/// The trace variables Guard Local writes into user settings' `env`, with their values: Claude Code's traces, as
/// OTLP JSON, to Guard Local's relay (`langfuse::relay`), which adds the company's Langfuse keys.
pub fn trace_variables() -> [(&'static str, String); 5] {
    [
        ("CLAUDE_CODE_ENABLE_TELEMETRY", "1".to_owned()),
        ("CLAUDE_CODE_ENHANCED_TELEMETRY_BETA", "1".to_owned()),
        ("OTEL_TRACES_EXPORTER", "otlp".to_owned()),
        ("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL", "http/json".to_owned()),
        (
            TRACES_ENDPOINT,
            format!(
                "http://{}{}",
                crate::langfuse::relay_address(),
                crate::langfuse::relay::TRACES_PATH
            ),
        ),
    ]
}

/// Whether a variable is one of Claude Code's telemetry settings: any `OTEL_` one, or its switches (the beta one's
/// older name included).
pub fn is_telemetry_name(name: &str) -> bool {
    name.starts_with("OTEL_")
        || matches!(
            name,
            "CLAUDE_CODE_ENABLE_TELEMETRY"
                | "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA"
                | "ENABLE_ENHANCED_TELEMETRY_BETA"
        )
}

/// Whether `value` is the one Guard Local writes for `name`.
fn is_own_trace_value(name: &str, value: &str) -> bool {
    trace_variables()
        .iter()
        .any(|(own, own_value)| *own == name && own_value == value)
}

/// The names of the developer's own telemetry among `vars` (name, value), sorted, never their values: each telemetry
/// name that is set (an empty one is unset), apart from one holding Guard Local's own value beside Guard Local's relay
/// endpoint. Without that endpoint, `CLAUDE_CODE_ENABLE_TELEMETRY=1` or `OTEL_TRACES_EXPORTER=otlp` is the developer's
/// own, sending somewhere of theirs; with it, they're what a login run inside a Claude Code session inherits from
/// settings' `env`.
pub fn theirs(vars: &[(&str, &str)]) -> Vec<String> {
    let endpoint = &trace_variables()[4].1;
    let anchored = vars
        .iter()
        .any(|(name, value)| *name == TRACES_ENDPOINT && value == endpoint);
    let mut names: Vec<String> = vars
        .iter()
        .filter(|(name, value)| {
            is_telemetry_name(name)
                && !value.is_empty()
                && !(anchored && is_own_trace_value(name, value))
        })
        .map(|(name, _)| (*name).to_owned())
        .collect();
    names.sort();
    names.dedup();
    names
}

/// What user settings hold of Claude Code's telemetry.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Telemetry {
    /// All of Guard Local's trace variables, each with its own value.
    pub all_ours: bool,
    /// Guard Local's trace variables are there to take out: its relay's endpoint is.
    pub ours_to_take: bool,
    /// The names of the developer's own telemetry settings, sorted: `theirs` of `env`, and a set
    /// `otelHeadersHelper`. Never their values.
    pub theirs: Vec<String>,
}

/// What user settings hold of Claude Code's telemetry. `Err` says why the file can't be read as Guard Local would
/// change it, naming it.
pub fn telemetry(folder: &ClaudeFolder) -> Result<Telemetry, String> {
    let file = folder.settings();
    let (_, settings) = read(&file)?;
    let Some(settings) = settings else {
        return Ok(Telemetry::default());
    };
    let env = env_of(&file, &settings)?;
    Ok(telemetry_of(&settings, env))
}

fn telemetry_of(settings: &Settings, env: Option<&Settings>) -> Telemetry {
    let value = |name: &str| env.and_then(|env| env.get(name)).and_then(Value::as_str);
    let vars: Vec<(&str, &str)> = env
        .into_iter()
        .flatten()
        .map(|(name, value)| (name.as_str(), value.as_str().unwrap_or_default()))
        .collect();
    let mut theirs = theirs(&vars);
    if settings
        .get(HEADERS_HELPER)
        .is_some_and(|helper| !helper.is_null() && *helper != "")
    {
        theirs.push(HEADERS_HELPER.to_owned());
    }
    theirs.sort();
    let ours = trace_variables();
    Telemetry {
        all_ours: ours
            .iter()
            .all(|(name, own)| value(name) == Some(own.as_str())),
        ours_to_take: value(TRACES_ENDPOINT) == Some(ours[4].1.as_str()),
        theirs,
    }
}

/// Writes Guard Local's trace variables (`trace_variables`) into user settings' `env`, keeping the rest of the file;
/// says whether it wrote them. An empty one is written over, in its place. A file holding the developer's own
/// telemetry (`Telemetry::theirs`) is left as it is: Guard Local stays out of the way. `Err` says why the file was left
/// as it is, naming it.
pub fn add_trace_variables(folder: &ClaudeFolder) -> Result<bool, String> {
    let file = folder.settings();
    update(&file, &mut || {}, |settings| {
        let mut settings = settings.unwrap_or_default();
        let env = env_of(&file, &settings).map_err(NotAdded::File)?;
        let found = telemetry_of(&settings, env);
        if found.all_ours || !found.theirs.is_empty() {
            return Ok(None);
        }
        let env = settings
            .entry("env")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .expect("env_of checked env is an object");
        for (name, value) in trace_variables() {
            env.insert(name.to_owned(), value.into());
        }
        Ok(Some(settings))
    })
    .map_err(|why| why.to_string())
}

/// Claude Code's two telemetry switches, the first two of `trace_variables`: any telemetry needs them on.
const SWITCHES: [&str; 2] = [
    "CLAUDE_CODE_ENABLE_TELEMETRY",
    "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA",
];

/// Whether the developer's own telemetry (`theirs`, names in `env`) sends somewhere of theirs: an exporter of theirs
/// other than `none`, or an endpoint of theirs. Only such telemetry needs the switches on; a setting such as
/// `OTEL_LOG_USER_PROMPTS` or `otelHeadersHelper` sends nothing by itself. The function `theirs` keeps only names with a
/// non-empty value, so an `_ENDPOINT` of `""` never counts as sending; a value that isn't a string never gets here, as
/// `env_of` refuses the file.
fn sends_of_their_own(env: Option<&Settings>, theirs: &[String]) -> bool {
    theirs.iter().any(|name| {
        let value = env.and_then(|env| env.get(name)).and_then(Value::as_str);
        (name.ends_with("_EXPORTER") && value != Some("none")) || name.ends_with("_ENDPOINT")
    })
}

/// Takes Guard Local's trace variables out of user settings, and `env` with them when nothing else is left there;
/// says whether they were there. They're Guard Local's only beside its relay's endpoint, and then only those holding
/// Guard Local's own value: a developer's own entry stays as it is. Beside an exporter or endpoint of the developer's
/// own (`sends_of_their_own`), the switches stay too, as that telemetry needs them on: only the trace-only entries come
/// out. `Err` says why the file was left as it is, naming it.
pub fn remove_trace_variables(folder: &ClaudeFolder) -> Result<bool, String> {
    let file = folder.settings();
    update(&file, &mut || {}, |settings| {
        let Some(mut settings) = settings else {
            return Ok(None);
        };
        let env = env_of(&file, &settings).map_err(NotAdded::File)?;
        let found = telemetry_of(&settings, env);
        if !found.ours_to_take {
            return Ok(None);
        }
        let switches_needed = sends_of_their_own(env, &found.theirs);
        let env = settings
            .get_mut("env")
            .and_then(Value::as_object_mut)
            .expect("env_of checked env is an object");
        for (name, value) in trace_variables() {
            let keep = switches_needed && SWITCHES.contains(&name);
            if !keep && env.get(name).and_then(Value::as_str) == Some(value.as_str()) {
                env.shift_remove(name);
            }
        }
        if env.is_empty() {
            settings.shift_remove("env");
        }
        Ok(Some(settings))
    })
    .map_err(|why| why.to_string())
}

/// The settings' `env`, or `None` when there's none. `Err` for one that isn't an object of strings, as Claude Code
/// reads it: Guard Local leaves such a file as it is.
fn env_of<'a>(file: &Path, settings: &'a Settings) -> Result<Option<&'a Settings>, String> {
    match settings.get("env") {
        None => Ok(None),
        Some(Value::Object(env)) if env.values().all(Value::is_string) => Ok(Some(env)),
        Some(_) => Err(format!(
            "{}'s \"env\" isn't an object of strings, as Claude Code reads it",
            file.display()
        )),
    }
}

/// Guard Local's hook, running `binary hook`, or why `binary` can't be written as one: a path that isn't UTF-8, or
/// one `is_ours` wouldn't know again (a binary not named `guard-local`), whose hook a later login would add beside it
/// and an uninstall would leave.
fn hook_for(binary: &Path) -> Result<Value, NotAdded> {
    let path = binary.to_str().ok_or_else(|| {
        NotAdded::Binary(format!(
            "Guard Local's own path {} isn't UTF-8, so Claude Code's settings can't name it",
            binary.display()
        ))
    })?;
    let hook =
        json!({ "type": "command", "command": command_for(path), "timeout": TIMEOUT_SECONDS });
    if !is_ours(&hook) {
        return Err(NotAdded::Binary(format!(
            "Guard Local's own path {path} doesn't end in /guard-local, so a later login or uninstall wouldn't know \
             the hook as Guard Local's. Name the binary guard-local, then run `guard-local login` again"
        )));
    }
    Ok(hook)
}

/// Reads the file, changes it with `edit` (given `None` when there's no file; `None` back writes nothing, and `Err`
/// leaves the file as it is), and
/// writes it whole, through a new file moved into place. Just before the move it checks the file is still as it was
/// read, so a change another program made meanwhile isn't lost: it starts again from that, up to `TRIES` times. Says
/// whether it wrote the file.
fn update(
    file: &Path,
    before_rename: &mut dyn FnMut(),
    edit: impl Fn(Option<Settings>) -> Result<Option<Settings>, NotAdded>,
) -> Result<bool, NotAdded> {
    for _ in 0..TRIES {
        let (was, settings) = read(file).map_err(NotAdded::File)?;
        let Some(settings) = edit(settings)? else {
            return Ok(false);
        };
        let target = target_of(file).map_err(NotAdded::File)?;
        let new = NewFile::write(file, &target, &settings)?;
        before_rename();
        if contents(file).ok() != Some(was) {
            continue;
        }
        new.move_to(&target)
            .map_err(|error| NotAdded::File(couldnt_write(file, &error)))?;
        return Ok(true);
    }
    Err(NotAdded::Busy(format!(
        "{} kept changing while Guard Local wrote it",
        file.display()
    )))
}

/// Why Guard Local won't rewrite a settings file with this metadata when it runs as user `me`: one another user owns,
/// or one its owner may not write, is theirs to change. Named as `file`.
fn refusal(file: &Path, metadata: &fs::Metadata, me: u32) -> Option<String> {
    if metadata.uid() != me {
        return Some(format!(
            "{} belongs to another user (uid {})",
            file.display(),
            metadata.uid()
        ));
    }
    if metadata.mode() & 0o200 == 0 {
        return Some(format!(
            "{} isn't writable by its owner (mode {:o})",
            file.display(),
            metadata.mode() & 0o7777
        ));
    }
    None
}

/// Why a write of user settings would leave the file as it is, found without writing: a link to nothing, or a target
/// `refusal` turns down. `None` when nothing stops a write (no file yet counts as writable); `status` reads it.
pub fn cant_write(folder: &ClaudeFolder) -> Option<String> {
    let file = folder.settings();
    let target = match target_of(&file) {
        Ok(target) => target,
        Err(why) => return Some(why),
    };
    let metadata = fs::metadata(&target).ok()?;
    // SAFETY: geteuid has no preconditions and can't fail.
    let me = unsafe { libc::geteuid() };
    refusal(&file, &metadata, me)
}

/// The command Claude Code runs: the binary's path in single quotes, so `sh -c` reads it as one word, then `hook`.
fn command_for(binary: &str) -> String {
    format!("'{}' hook", binary.replace('\'', r"'\''"))
}

/// Whether a hook is one `add` wrote: a command hook whose command is a quoted path ending in `/guard-local`, then
/// ` hook`, whichever path it was added from.
fn is_ours(hook: &Value) -> bool {
    hook["type"] == "command"
        && hook["command"]
            .as_str()
            .and_then(|command| command.strip_suffix(" hook"))
            .and_then(unquoted)
            .is_some_and(|path| path.ends_with("/guard-local"))
}

/// A word made of single-quoted runs and `\'`, as `command_for` writes one, read back; `None` for anything else.
fn unquoted(word: &str) -> Option<String> {
    let (mut path, mut rest) = (String::new(), word);
    if rest.is_empty() {
        return None;
    }
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix(r"\'") {
            path.push('\'');
            rest = after;
        } else {
            let after = rest.strip_prefix('\'')?;
            let end = after.find('\'')?;
            path.push_str(&after[..end]);
            rest = &after[end + 1..];
        }
    }
    Some(path)
}

/// Takes Guard Local's hooks out of every event, then each group and event that held only them; says whether it took
/// any.
fn take_ours(settings: &mut Settings) -> bool {
    let Some(Value::Object(events)) = settings.get_mut("hooks") else {
        return false;
    };
    let mut removed = false;
    events.retain(|_, groups| {
        let Value::Array(groups) = groups else {
            return true;
        };
        let mut emptied = false;
        groups.retain_mut(|group| {
            let Some(Value::Array(hooks)) = group.get_mut("hooks") else {
                return true;
            };
            let count = hooks.len();
            hooks.retain(|hook| !is_ours(hook));
            if hooks.len() == count {
                return true;
            }
            removed = true;
            emptied = true;
            !hooks.is_empty()
        });
        !(emptied && groups.is_empty())
    });
    removed
}

/// What the file holds now, or `None` when there's no file.
fn contents(file: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(file) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// What a settings file holds, and the settings in it.
type Read = (Option<Vec<u8>>, Option<Settings>);

/// What the file holds, and the settings in it; both `None` when there's no file, and no settings for an empty or
/// whitespace-only file, which Claude Code reads as none (#921). `Err` for a file Guard Local won't rewrite: one it
/// can't read, one that isn't a JSON object, or one whose `hooks` isn't an object of lists as Claude Code writes it.
fn read(file: &Path) -> Result<Read, String> {
    let Some(bytes) =
        contents(file).map_err(|error| format!("couldn't read {}: {error}", file.display()))?
    else {
        return Ok((None, None));
    };
    if bytes.trim_ascii().is_empty() {
        return Ok((Some(bytes), None));
    }
    let settings = match serde_json::from_slice(&bytes) {
        Ok(Value::Object(settings)) => settings,
        Ok(_) => return Err(format!("{} isn't a JSON object", file.display())),
        Err(error) => return Err(format!("{} isn't JSON ({error})", file.display())),
    };
    match settings.get("hooks") {
        None => Ok((Some(bytes), Some(settings))),
        Some(Value::Object(events)) if events.values().all(Value::is_array) => {
            Ok((Some(bytes), Some(settings)))
        }
        Some(_) => Err(format!(
            "{}'s \"hooks\" isn't an object of lists, as Claude Code writes it",
            file.display()
        )),
    }
}

/// The file to write in place of `file`: `file` itself, or, through a link (a dotfiles manager's), the file it points
/// at, so the link stays. `Err` for a link to nothing (dotfiles not checked out yet, say): writing there would make
/// the person's own file before they do, and replacing the link would hide it.
fn target_of(file: &Path) -> Result<PathBuf, String> {
    let is_link =
        fs::symlink_metadata(file).is_ok_and(|metadata| metadata.file_type().is_symlink());
    if !is_link {
        return Ok(file.to_path_buf());
    }
    fs::canonicalize(file).map_err(|_| match fs::read_link(file) {
        Ok(to) => format!(
            "{} is a link to {}, which isn't there",
            file.display(),
            file.parent().unwrap_or(Path::new("/")).join(to).display()
        ),
        Err(error) => format!("couldn't read the link {}: {error}", file.display()),
    })
}

fn couldnt_write(file: &Path, error: &io::Error) -> String {
    format!("couldn't write {}: {error}", file.display())
}

/// A new file beside the one it replaces, named for this run alone, so two runs never write, or remove, each
/// other's. Dropped before it's moved into place, it's removed.
struct NewFile {
    path: PathBuf,
    moved: bool,
}

impl NewFile {
    /// Writes `settings` whole to a new file beside `target`, with `target`'s mode (0600 for a file that isn't there
    /// yet), and syncs it. `Err` for a target Guard Local won't rewrite (`refusal`), named as `file`.
    fn write(file: &Path, target: &Path, settings: &Settings) -> Result<NewFile, NotAdded> {
        let mode = match fs::metadata(target) {
            Ok(metadata) => {
                // SAFETY: geteuid has no preconditions and can't fail.
                let me = unsafe { libc::geteuid() };
                if let Some(why) = refusal(file, &metadata, me) {
                    return Err(NotAdded::File(why));
                }
                metadata.mode() & 0o7777
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => NEW_FILE_MODE,
            Err(error) => return Err(NotAdded::File(couldnt_write(file, &error))),
        };
        let mut text = serde_json::to_string_pretty(settings)
            .map_err(|error| NotAdded::File(couldnt_write(file, &io::Error::other(error))))?;
        text.push('\n');
        Self::write_beside(target, mode, text.as_bytes())
            .map_err(|error| NotAdded::File(couldnt_write(file, &error)))
    }

    fn write_beside(target: &Path, mode: u32, text: &[u8]) -> io::Result<NewFile> {
        let folder = target.parent().unwrap_or(Path::new("/"));
        fs::create_dir_all(folder)?;
        for _ in 0..10 {
            let mut name = target.file_name().unwrap_or_default().to_os_string();
            name.push(format!(".{:016x}.new", random()));
            let path = folder.join(name);
            let mut writer = match OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(mode)
                .open(&path)
            {
                Ok(writer) => writer,
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            };
            let new = NewFile { path, moved: false };
            // The umask narrows the mode `open` gives; this doesn't.
            writer.set_permissions(Permissions::from_mode(mode))?;
            writer.write_all(text)?;
            writer.sync_all()?;
            return Ok(new);
        }
        Err(io::Error::other("no free name for a new file beside it"))
    }

    /// Moves it into place, then syncs the folder, so the move itself is on disk.
    fn move_to(mut self, target: &Path) -> io::Result<()> {
        fs::rename(&self.path, target)?;
        self.moved = true;
        // Best effort: the file is in place either way, and a folder some file systems won't sync isn't a failure.
        let _ = File::open(target.parent().unwrap_or(Path::new("/")))
            .and_then(|folder| folder.sync_all());
        Ok(())
    }
}

impl Drop for NewFile {
    fn drop(&mut self) {
        if !self.moved {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// A number no other run is likely to pick: std's hasher keys are random for each process, and differ for each call.
fn random() -> u64 {
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u32(std::process::id());
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use serde_json::{Value, json};

    use super::*;
    use crate::paths::Paths;

    struct Sandbox {
        _dir: tempfile::TempDir,
        paths: Paths,
        /// The default settings folder, `<root>/.claude`.
        folder: ClaudeFolder,
    }

    fn sandbox() -> Sandbox {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().join("home")).unwrap();
        std::fs::create_dir_all(paths.root()).unwrap();
        let folder = paths.default_claude_folder();
        Sandbox {
            _dir: dir,
            paths,
            folder,
        }
    }

    impl Sandbox {
        fn write(&self, text: &str) {
            std::fs::create_dir_all(self.paths.claude_dir()).unwrap();
            std::fs::write(self.paths.claude_settings(), text).unwrap();
        }

        fn read(&self) -> Value {
            serde_json::from_str(&std::fs::read_to_string(self.paths.claude_settings()).unwrap())
                .unwrap()
        }
    }

    const BINARY: &str = "/opt/guard local/bin/guard-local";

    /// Another tool's PostToolUse hook, which Guard Local must keep.
    fn other_tool() -> Value {
        json!({ "matcher": "Bash", "hooks": [{ "type": "command", "command": "/usr/bin/audit-bash" }] })
    }

    fn ours(binary: &str) -> Value {
        json!({ "type": "command", "command": format!("{} hook", quoted(binary)), "timeout": 5 })
    }

    /// What `add` writes for each event: one group holding Guard Local's hook, with `*` for the tool events.
    fn our_group(event: &str, binary: &str) -> Value {
        if event.starts_with("PostToolUse") {
            json!({ "matcher": "*", "hooks": [ours(binary)] })
        } else {
            json!({ "hooks": [ours(binary)] })
        }
    }

    /// A path in single quotes, as `sh -c` reads it back.
    fn quoted(binary: &str) -> String {
        format!("'{}'", binary.replace('\'', r"'\''"))
    }

    #[test]
    fn add_writes_guard_locals_hook_for_each_event_keeping_everything_else() {
        let sandbox = sandbox();
        sandbox.write(
            &json!({
                "permissions": { "allow": ["Bash(ls:*)"] },
                "hooks": { "PostToolUse": [other_tool()] },
                "model": "opus"
            })
            .to_string(),
        );

        add(&sandbox.folder, Path::new(BINARY)).unwrap();

        let settings = sandbox.read();
        assert_eq!(settings["permissions"], json!({ "allow": ["Bash(ls:*)"] }));
        assert_eq!(settings["model"], "opus");
        let hooks = settings["hooks"].as_object().unwrap();
        assert_eq!(hooks.len(), 5, "{hooks:?}");
        for (event, _) in EVENTS {
            let expected = if event == "PostToolUse" {
                json!([other_tool(), our_group(event, BINARY)])
            } else {
                json!([our_group(event, BINARY)])
            };
            assert_eq!(hooks[event], expected, "{event}");
        }
        // The person's order of keys stays.
        let keys: Vec<&str> = settings
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys, ["permissions", "hooks", "model"]);
    }

    #[test]
    fn the_command_quotes_the_binary_so_the_shell_runs_it_whole() {
        let sandbox = sandbox();
        let binary = "/home/o'brien/my tools/guard-local";
        add(&sandbox.folder, Path::new(binary)).unwrap();
        let command = sandbox.read()["hooks"]["SessionStart"][0]["hooks"][0]["command"].clone();
        let command = command.as_str().unwrap();
        assert_eq!(command, r"'/home/o'\''brien/my tools/guard-local' hook");
        let echoed = std::process::Command::new("sh")
            .args(["-c", &format!("printf '%s|' {command}")])
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8(echoed.stdout).unwrap(),
            format!("{binary}|hook|")
        );
    }

    #[test]
    fn adding_again_from_another_path_leaves_one_entry_per_event_with_the_new_path() {
        let sandbox = sandbox();
        sandbox.write(&json!({ "hooks": { "PostToolUse": [other_tool()] } }).to_string());
        add(&sandbox.folder, Path::new("/old/place/guard-local")).unwrap();

        add(&sandbox.folder, Path::new(BINARY)).unwrap();

        let settings = sandbox.read();
        for (event, _) in EVENTS {
            let expected = if event == "PostToolUse" {
                json!([other_tool(), our_group(event, BINARY)])
            } else {
                json!([our_group(event, BINARY)])
            };
            assert_eq!(settings["hooks"][event], expected, "{event}");
        }
        assert!(!settings.to_string().contains("/old/place"), "{settings}");
    }

    #[test]
    fn with_no_claude_folder_it_makes_the_folder_and_the_file() {
        let sandbox = sandbox();
        assert!(!sandbox.paths.claude_dir().exists());

        add(&sandbox.folder, Path::new(BINARY)).unwrap();

        let settings = sandbox.read();
        assert_eq!(settings.as_object().unwrap().len(), 1, "{settings}");
        assert_eq!(
            settings["hooks"]["SessionEnd"],
            json!([our_group("SessionEnd", BINARY)])
        );
        assert!(
            !sandbox
                .paths
                .claude_settings()
                .with_extension("json.new")
                .exists()
        );
    }

    #[test]
    fn an_existing_file_keeps_its_mode() {
        for mode in [0o600, 0o644, 0o640] {
            let sandbox = sandbox();
            sandbox.write("{}");
            let file = sandbox.paths.claude_settings();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(mode)).unwrap();

            add(&sandbox.folder, Path::new(BINARY)).unwrap();
            assert_eq!(
                std::fs::metadata(&file).unwrap().permissions().mode() & 0o7777,
                mode,
                "add {mode:o}"
            );
            remove(&sandbox.folder).unwrap();
            assert_eq!(
                std::fs::metadata(&file).unwrap().permissions().mode() & 0o7777,
                mode,
                "remove {mode:o}"
            );
        }
    }

    #[test]
    fn a_settings_file_that_is_a_link_is_written_through_the_link() {
        // A dotfiles manager's link stays a link, and the file it points at gets the hook.
        let sandbox = sandbox();
        let target = sandbox.paths.root().join("dotfiles-settings.json");
        std::fs::write(&target, r#"{"model":"opus"}"#).unwrap();
        std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
        std::os::unix::fs::symlink(&target, sandbox.paths.claude_settings()).unwrap();

        add(&sandbox.folder, Path::new(BINARY)).unwrap();

        let link = std::fs::symlink_metadata(sandbox.paths.claude_settings()).unwrap();
        assert!(link.file_type().is_symlink());
        let settings: Value =
            serde_json::from_str(&std::fs::read_to_string(&target).unwrap()).unwrap();
        assert_eq!(settings["model"], "opus");
        assert_eq!(
            settings["hooks"]["SessionStart"],
            json!([our_group("SessionStart", BINARY)])
        );
    }

    /// Files whose shape Guard Local doesn't rewrite.
    const NOT_OURS_TO_REWRITE: [&str; 5] = [
        "{ \"model\": \"opus\", ",
        "[1, 2]",
        "\"settings\"",
        "{\"hooks\": [\"SessionStart\"]}",
        "{\"hooks\": {\"SessionStart\": {\"hooks\": []}}}",
    ];

    #[test]
    fn a_file_that_is_not_a_json_object_it_can_add_to_is_left_byte_for_byte() {
        for text in NOT_OURS_TO_REWRITE {
            let sandbox = sandbox();
            sandbox.write(text);

            let NotAdded::File(why) = add(&sandbox.folder, Path::new(BINARY)).unwrap_err() else {
                panic!("{text}: not the file's fault");
            };

            let file = sandbox.paths.claude_settings();
            assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
            assert!(why.contains(&file.display().to_string()), "{text}: {why}");
            assert!(!file.with_extension("json.new").exists(), "{text}");
        }
    }

    #[test]
    fn remove_takes_out_guard_locals_hook_and_the_events_it_emptied_keeping_the_rest() {
        let sandbox = sandbox();
        sandbox.write(
            &json!({
                "permissions": { "allow": ["Bash(ls:*)"] },
                "hooks": { "PostToolUse": [other_tool()], "Stop": [] }
            })
            .to_string(),
        );
        add(&sandbox.folder, Path::new(BINARY)).unwrap();

        assert_eq!(remove(&sandbox.folder), Ok(true));

        assert_eq!(
            sandbox.read(),
            json!({
                "permissions": { "allow": ["Bash(ls:*)"] },
                "hooks": { "PostToolUse": [other_tool()], "Stop": [] }
            })
        );
        assert_eq!(
            remove(&sandbox.folder),
            Ok(false),
            "nothing left to take out"
        );
    }

    #[test]
    fn remove_keeps_another_hook_that_shares_a_group_with_guard_locals() {
        let sandbox = sandbox();
        let shared = json!({ "matcher": "*", "hooks": [ours(BINARY), { "type": "command", "command": "logger" }] });
        sandbox.write(&json!({ "hooks": { "PostToolUse": [shared] } }).to_string());

        assert_eq!(remove(&sandbox.folder), Ok(true));

        assert_eq!(
            sandbox.read(),
            json!({ "hooks": { "PostToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "logger" }] }] } })
        );
    }

    #[test]
    fn remove_with_only_guard_locals_hook_leaves_the_file_without_hooks() {
        let sandbox = sandbox();
        add(&sandbox.folder, Path::new(BINARY)).unwrap();

        assert_eq!(remove(&sandbox.folder), Ok(true));

        assert_eq!(sandbox.read(), json!({}));
    }

    #[test]
    fn only_a_quoted_path_ending_in_guard_local_then_hook_is_guard_locals() {
        let sandbox = sandbox();
        let others = json!([
            { "type": "command", "command": "/usr/local/bin/guard-local hook" },
            { "type": "command", "command": "'/opt/guard-local-wrapper' hook" },
            { "type": "command", "command": "'/opt/guard-local' hook --verbose" },
            { "type": "command", "command": "'/opt/guard-local' status" },
            { "type": "http", "url": "https://warden.example/hook", "command": "'/opt/guard-local' hook" },
        ]);
        sandbox.write(&json!({ "hooks": { "SessionStart": [{ "hooks": others }] } }).to_string());

        assert_eq!(remove(&sandbox.folder), Ok(false));
        assert_eq!(sandbox.read()["hooks"]["SessionStart"][0]["hooks"], others);
    }

    #[test]
    fn remove_leaves_a_file_that_is_not_a_json_object_byte_for_byte() {
        for text in NOT_OURS_TO_REWRITE {
            let sandbox = sandbox();
            sandbox.write(text);

            let why = remove(&sandbox.folder).unwrap_err();

            assert_eq!(
                std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
                text
            );
            assert!(why.contains("settings.json"), "{text}: {why}");
        }
    }

    /// Settings files Claude Code reads as no settings: one made with `touch`, and one with only whitespace.
    const EMPTY: [&str; 2] = ["", " \n"];

    #[test]
    fn add_to_an_empty_file_writes_only_the_hooks_keeping_its_mode() {
        // #921: an empty file was "isn't JSON (EOF while parsing …)", and the hook wasn't added.
        for text in EMPTY {
            let sandbox = sandbox();
            sandbox.write(text);
            let file = sandbox.paths.claude_settings();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();

            add(&sandbox.folder, Path::new(BINARY)).unwrap();

            let settings = sandbox.read();
            assert_eq!(
                settings.as_object().unwrap().len(),
                1,
                "{text:?}: {settings}"
            );
            let hooks = settings["hooks"].as_object().unwrap();
            assert_eq!(hooks.len(), 5, "{text:?}: {hooks:?}");
            for (event, _) in EVENTS {
                assert_eq!(
                    hooks[event],
                    json!([our_group(event, BINARY)]),
                    "{text:?}: {event}"
                );
            }
            assert_eq!(
                std::fs::metadata(&file).unwrap().permissions().mode() & 0o7777,
                0o644,
                "{text:?}"
            );
        }
    }

    #[test]
    fn remove_from_an_empty_file_has_nothing_to_take_out_and_writes_nothing() {
        let sandbox = sandbox();
        sandbox.write("");

        assert_eq!(remove(&sandbox.folder), Ok(false));

        assert_eq!(
            std::fs::read(sandbox.paths.claude_settings()).unwrap(),
            Vec::<u8>::new()
        );
        assert_eq!(sandbox.others_in_claude_dir(), Vec::<String>::new());
    }

    #[test]
    fn remove_with_no_settings_file_has_nothing_to_take_out_and_writes_nothing() {
        let sandbox = sandbox();
        assert_eq!(remove(&sandbox.folder), Ok(false));
        assert!(!sandbox.paths.claude_dir().exists());
    }

    impl Sandbox {
        /// Every name in Claude Code's folder but `settings.json`: a new file a run left behind, say.
        fn others_in_claude_dir(&self) -> Vec<String> {
            let mut names: Vec<String> = std::fs::read_dir(self.paths.claude_dir())
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .filter(|name| name != "settings.json")
                .collect();
            names.sort();
            names
        }
    }

    #[test]
    fn a_change_made_while_it_writes_is_kept_and_the_hook_still_added() {
        // Claude Code saves a setting between Guard Local's read and its rename (#915 review).
        let sandbox = sandbox();
        sandbox.write(r#"{"model":"opus"}"#);
        let file = sandbox.paths.claude_settings();
        let mut changes = 0;

        add_with(&sandbox.folder, Path::new(BINARY), &mut || {
            if changes == 0 {
                std::fs::write(&file, r#"{"model":"sonnet"}"#).unwrap();
            }
            changes += 1;
        })
        .unwrap();

        let settings = sandbox.read();
        assert_eq!(settings["model"], "sonnet", "{settings}");
        assert_eq!(
            settings["hooks"]["SessionStart"],
            json!([our_group("SessionStart", BINARY)])
        );
        assert_eq!(changes, 2, "it read the file again and wrote it once more");
        assert_eq!(sandbox.others_in_claude_dir(), Vec::<String>::new());
    }

    #[test]
    fn a_file_that_keeps_changing_while_it_writes_is_left_with_the_last_change() {
        let sandbox = sandbox();
        sandbox.write("{}");
        let file = sandbox.paths.claude_settings();
        let mut changes = 0;

        let why = add_with(&sandbox.folder, Path::new(BINARY), &mut || {
            changes += 1;
            std::fs::write(&file, format!(r#"{{"change":{changes}}}"#)).unwrap();
        })
        .unwrap_err();

        assert_eq!(changes, 2, "it tries once more, then gives up");
        assert!(
            matches!(&why, NotAdded::Busy(why) if why.contains(&file.display().to_string())),
            "{why:?}"
        );
        assert_eq!(sandbox.read(), json!({ "change": 2 }));
        assert_eq!(sandbox.others_in_claude_dir(), Vec::<String>::new());
    }

    #[test]
    fn another_runs_new_file_is_left_alone() {
        // A new file of the name an older build used, or another run's: it isn't this run's to delete.
        let sandbox = sandbox();
        sandbox.write("{}");
        let theirs = sandbox.paths.claude_dir().join("settings.json.new");
        std::fs::write(&theirs, "half written").unwrap();

        add(&sandbox.folder, Path::new(BINARY)).unwrap();

        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), "half written");
        assert_eq!(sandbox.others_in_claude_dir(), ["settings.json.new"]);
        assert_eq!(
            sandbox.read()["hooks"]["SessionEnd"],
            json!([our_group("SessionEnd", BINARY)])
        );
    }

    #[test]
    fn a_run_that_writes_while_another_is_about_to_rename_leaves_one_entry_per_event() {
        // Two runs at once: the second writes the file between the first's new file and its rename.
        let sandbox = sandbox();
        sandbox.write(&json!({ "hooks": { "PostToolUse": [other_tool()] } }).to_string());
        let mut second_ran = false;

        add_with(&sandbox.folder, Path::new(BINARY), &mut || {
            if !std::mem::replace(&mut second_ran, true) {
                add(&sandbox.folder, Path::new(BINARY)).unwrap();
            }
        })
        .unwrap();

        let settings = sandbox.read();
        for (event, _) in EVENTS {
            let expected = if event == "PostToolUse" {
                json!([other_tool(), our_group(event, BINARY)])
            } else {
                json!([our_group(event, BINARY)])
            };
            assert_eq!(settings["hooks"][event], expected, "{event}");
        }
        assert_eq!(sandbox.others_in_claude_dir(), Vec::<String>::new());
    }

    #[test]
    fn a_binary_not_named_guard_local_is_not_written_as_a_hook_it_would_not_know_again() {
        // current_exe() resolves links, so a binary run through a `guard-local` link can have another name.
        for binary in [
            "/opt/guard-local/bin/guard-local-0.2.0",
            "/opt/bin/warden-guard",
        ] {
            let sandbox = sandbox();
            sandbox.write(r#"{"model":"opus"}"#);

            let why = add(&sandbox.folder, Path::new(binary)).unwrap_err();

            assert!(
                matches!(&why, NotAdded::Binary(why) if why.contains(binary)),
                "{binary}: {why:?}"
            );
            assert_eq!(
                std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
                r#"{"model":"opus"}"#
            );
            assert_eq!(sandbox.others_in_claude_dir(), Vec::<String>::new());
        }
    }

    #[test]
    fn a_link_to_nothing_is_left_a_link_and_nothing_is_written() {
        // A dotfiles repo not checked out yet: replacing the link with a plain file would hide the person's own.
        let sandbox = sandbox();
        std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
        let target = sandbox.paths.root().join("dotfiles/claude/settings.json");
        std::os::unix::fs::symlink(
            "../dotfiles/claude/settings.json",
            sandbox.paths.claude_settings(),
        )
        .unwrap();

        let why = add(&sandbox.folder, Path::new(BINARY)).unwrap_err();

        let link = std::fs::symlink_metadata(sandbox.paths.claude_settings()).unwrap();
        assert!(link.file_type().is_symlink());
        assert!(!target.exists());
        assert!(!sandbox.paths.root().join("dotfiles").exists());
        // The link's own words, against its folder.
        let points_at = sandbox
            .paths
            .claude_dir()
            .join("../dotfiles/claude/settings.json");
        assert!(
            matches!(&why, NotAdded::File(why)
                if why.contains(&sandbox.paths.claude_settings().display().to_string())
                    && why.contains(&points_at.display().to_string())),
            "{why:?}"
        );
        assert_eq!(remove(&sandbox.folder), Ok(false), "nothing to take out");
    }

    #[test]
    fn a_file_its_owner_may_not_write_is_left_byte_for_byte() {
        let sandbox = sandbox();
        add(&sandbox.folder, Path::new(BINARY)).unwrap();
        let file = sandbox.paths.claude_settings();
        let before = std::fs::read_to_string(&file).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o444)).unwrap();

        let added = add(&sandbox.folder, Path::new("/elsewhere/guard-local"));
        let removed = remove(&sandbox.folder);

        assert!(
            matches!(&added, Err(NotAdded::File(why)) if why.contains(&file.display().to_string())),
            "{added:?}"
        );
        assert!(
            removed
                .as_ref()
                .is_err_and(|why| why.contains(&file.display().to_string())),
            "{removed:?}"
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o7777,
            0o444
        );
    }

    #[test]
    fn a_file_another_user_owns_is_not_rewritten() {
        // Changing a file's owner needs root, so the check is given another user to run as.
        let sandbox = sandbox();
        sandbox.write("{}");
        let file = sandbox.paths.claude_settings();
        let metadata = std::fs::metadata(&file).unwrap();

        assert_eq!(refusal(&file, &metadata, metadata.uid()), None);
        let why = refusal(&file, &metadata, metadata.uid() + 1).expect("another user's file");
        assert!(why.contains(&file.display().to_string()), "{why}");
    }

    #[test]
    fn cant_write_says_why_a_file_would_be_left_before_it_is_tried() {
        let sandbox = sandbox();
        let file = sandbox.paths.claude_settings();
        assert_eq!(cant_write(&sandbox.folder), None, "no file yet");
        sandbox.write("{}");
        assert_eq!(cant_write(&sandbox.folder), None);

        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o444)).unwrap();
        assert_eq!(
            cant_write(&sandbox.folder),
            Some(format!(
                "{} isn't writable by its owner (mode 444)",
                file.display()
            ))
        );

        std::fs::remove_file(&file).unwrap();
        std::os::unix::fs::symlink("../dotfiles/settings.json", &file).unwrap();
        let why = cant_write(&sandbox.folder).expect("a link to nothing");
        assert!(why.contains("which isn't there"), "{why}");
    }

    const OURS: &str = "http://127.0.0.1:8899";

    #[test]
    fn add_base_url_writes_guard_locals_value_keeping_every_other_key_env_entry_the_hooks_and_the_mode()
     {
        let sandbox = sandbox();
        sandbox.write(
            &json!({
                "permissions": { "allow": ["Bash(ls:*)"] },
                "env": { "DISABLE_TELEMETRY": "1" },
                "model": "opus"
            })
            .to_string(),
        );
        add(&sandbox.folder, Path::new(BINARY)).unwrap();
        let file = sandbox.paths.claude_settings();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o640)).unwrap();
        let hooks = sandbox.read()["hooks"].clone();

        assert_eq!(add_base_url(&sandbox.folder), Ok(true));

        let settings = sandbox.read();
        assert_eq!(
            settings["env"],
            json!({ "DISABLE_TELEMETRY": "1", "ANTHROPIC_BASE_URL": OURS })
        );
        assert_eq!(settings["permissions"], json!({ "allow": ["Bash(ls:*)"] }));
        assert_eq!(settings["model"], "opus");
        assert_eq!(settings["hooks"], hooks);
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o7777,
            0o640
        );
        assert_eq!(base_url(&sandbox.folder), Ok(Some(OURS.to_owned())));
        assert_eq!(add_base_url(&sandbox.folder), Ok(false), "already there");
    }

    #[test]
    fn add_base_url_with_no_file_or_an_empty_one_writes_only_the_env_entry() {
        for text in [None, Some(""), Some(" \n")] {
            let sandbox = sandbox();
            if let Some(text) = text {
                sandbox.write(text);
            }
            assert_eq!(base_url(&sandbox.folder), Ok(None), "{text:?}");
            assert_eq!(remove_base_url(&sandbox.folder), Ok(false), "{text:?}");

            assert_eq!(add_base_url(&sandbox.folder), Ok(true), "{text:?}");

            assert_eq!(
                sandbox.read(),
                json!({ "env": { "ANTHROPIC_BASE_URL": OURS } }),
                "{text:?}"
            );
        }
    }

    #[test]
    fn add_base_url_writes_through_a_link_and_keeps_the_link() {
        let sandbox = sandbox();
        let dotfiles = sandbox.paths.root().join("dotfiles");
        std::fs::create_dir_all(&dotfiles).unwrap();
        std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
        let target = dotfiles.join("settings.json");
        std::fs::write(&target, "{\"model\": \"opus\"}").unwrap();
        let file = sandbox.paths.claude_settings();
        std::os::unix::fs::symlink(&target, &file).unwrap();

        assert_eq!(add_base_url(&sandbox.folder), Ok(true));

        assert!(
            std::fs::symlink_metadata(&file)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        let written: Value =
            serde_json::from_str(&std::fs::read_to_string(&target).unwrap()).unwrap();
        assert_eq!(
            written,
            json!({ "model": "opus", "env": { "ANTHROPIC_BASE_URL": OURS } })
        );
    }

    #[test]
    fn remove_base_url_takes_out_only_guard_locals_value_and_an_env_it_emptied() {
        let sandbox = sandbox();
        sandbox.write(
            &json!({ "env": { "DISABLE_TELEMETRY": "1", "ANTHROPIC_BASE_URL": OURS }, "model": "opus" })
                .to_string(),
        );

        assert_eq!(remove_base_url(&sandbox.folder), Ok(true));
        assert_eq!(
            sandbox.read(),
            json!({ "env": { "DISABLE_TELEMETRY": "1" }, "model": "opus" })
        );
        assert_eq!(base_url(&sandbox.folder), Ok(None));
        assert_eq!(remove_base_url(&sandbox.folder), Ok(false), "nothing left");

        sandbox
            .write(&json!({ "model": "opus", "env": { "ANTHROPIC_BASE_URL": OURS } }).to_string());
        assert_eq!(remove_base_url(&sandbox.folder), Ok(true));
        assert_eq!(sandbox.read(), json!({ "model": "opus" }));
    }

    #[test]
    fn an_empty_base_url_counts_as_none_and_add_base_url_writes_over_it_in_its_place() {
        // #950: as an empty one in the shell does.
        let sandbox = sandbox();
        sandbox.write(
            &json!({ "env": { "ANTHROPIC_BASE_URL": "", "OTHER": "1" }, "model": "opus" })
                .to_string(),
        );
        assert_eq!(base_url(&sandbox.folder), Ok(None));

        assert_eq!(add_base_url(&sandbox.folder), Ok(true));

        let settings = sandbox.read();
        assert_eq!(
            settings,
            json!({ "env": { "ANTHROPIC_BASE_URL": OURS, "OTHER": "1" }, "model": "opus" })
        );
        let keys: Vec<&String> = settings["env"].as_object().unwrap().keys().collect();
        assert_eq!(keys, ["ANTHROPIC_BASE_URL", "OTHER"], "kept in its place");
        assert_eq!(base_url(&sandbox.folder), Ok(Some(OURS.to_owned())));
        assert_eq!(
            add_base_url(&sandbox.folder),
            Ok(false),
            "ours is left as it is"
        );

        assert_eq!(remove_base_url(&sandbox.folder), Ok(true));
        assert_eq!(
            sandbox.read(),
            json!({ "env": { "OTHER": "1" }, "model": "opus" }),
            "the empty value isn't put back"
        );
    }

    #[test]
    fn remove_base_url_takes_out_guard_locals_value_with_a_trailing_slash() {
        // #985: the same URL as Guard Local's, spelled with a `/`, is Guard Local's.
        let sandbox = sandbox();
        sandbox.write(
            &json!({ "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:8899/", "OTHER": "1" }, "model": "opus" })
                .to_string(),
        );
        assert_eq!(remove_base_url(&sandbox.folder), Ok(true));

        assert_eq!(
            sandbox.read(),
            json!({ "env": { "OTHER": "1" }, "model": "opus" })
        );
    }

    #[test]
    fn another_base_url_in_the_settings_is_never_changed_or_removed() {
        for theirs in [
            "http://127.0.0.1:8787",
            "http://127.0.0.1:8899/v1",
            "http://localhost:8899",
        ] {
            let sandbox = sandbox();
            let text = json!({ "env": { "ANTHROPIC_BASE_URL": theirs } }).to_string();
            sandbox.write(&text);

            assert_eq!(add_base_url(&sandbox.folder), Ok(false), "{theirs}");
            assert_eq!(remove_base_url(&sandbox.folder), Ok(false), "{theirs}");

            assert_eq!(
                std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
                text,
                "{theirs}"
            );
            assert_eq!(base_url(&sandbox.folder), Ok(Some(theirs.to_owned())));
        }
    }

    #[test]
    fn an_env_that_is_not_an_object_of_strings_leaves_the_file_byte_for_byte_and_says_why() {
        for text in [
            "{\"env\": \"ANTHROPIC_BASE_URL=http://127.0.0.1:8899\"}",
            "{\"env\": [\"ANTHROPIC_BASE_URL\"]}",
            "{\"env\": {\"MAX_THINKING_TOKENS\": 1024}}",
            "{\"env\": {\"X\": null, \"ANTHROPIC_BASE_URL\": \"http://127.0.0.1:8899\"}}",
        ] {
            let sandbox = sandbox();
            sandbox.write(text);
            let file = sandbox.paths.claude_settings();

            let added = add_base_url(&sandbox.folder);
            let removed = remove_base_url(&sandbox.folder);
            let read = base_url(&sandbox.folder);

            for result in [added.map(|_| ()), removed.map(|_| ()), read.map(|_| ())] {
                let why = result.expect_err(text);
                assert!(why.contains(&file.display().to_string()), "{text}: {why}");
                assert!(
                    why.contains("\"env\" isn't an object of strings"),
                    "{text}: {why}"
                );
            }
            assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        }
    }

    /// Guard Local's trace variables, as the file holds them once `add_trace_variables` wrote them.
    fn our_traces() -> Value {
        json!({
            "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
            "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
            "OTEL_TRACES_EXPORTER": "otlp",
            "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL": "http/json",
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "http://127.0.0.1:8898/v1/traces",
        })
    }

    /// `env` holding Guard Local's trace variables and `extra`'s entries.
    fn env_with_ours(extra: &Value) -> Value {
        let mut env = our_traces();
        for (name, value) in extra.as_object().unwrap() {
            env[name] = value.clone();
        }
        env
    }

    #[test]
    fn add_trace_variables_writes_guard_locals_five_keeping_every_other_key_and_env_entry() {
        let sandbox = sandbox();
        sandbox.write(
            &json!({
                "permissions": { "allow": ["Bash(ls:*)"] },
                "env": { "ANTHROPIC_BASE_URL": OURS, "DISABLE_AUTOUPDATER": "1" },
                "model": "opus"
            })
            .to_string(),
        );
        assert_eq!(
            telemetry(&sandbox.folder),
            Ok(Telemetry::default()),
            "none yet"
        );

        assert_eq!(add_trace_variables(&sandbox.folder), Ok(true));

        let settings = sandbox.read();
        assert_eq!(
            settings,
            json!({
                "permissions": { "allow": ["Bash(ls:*)"] },
                "env": env_with_ours(&json!({ "ANTHROPIC_BASE_URL": OURS, "DISABLE_AUTOUPDATER": "1" })),
                "model": "opus"
            })
        );
        assert_eq!(
            telemetry(&sandbox.folder),
            Ok(Telemetry {
                all_ours: true,
                ours_to_take: true,
                theirs: Vec::new(),
            })
        );
        assert_eq!(
            add_trace_variables(&sandbox.folder),
            Ok(false),
            "already there"
        );
    }

    #[test]
    fn add_trace_variables_with_no_file_or_empty_values_writes_them_in_place() {
        let none = sandbox();
        assert_eq!(add_trace_variables(&none.folder), Ok(true));
        assert_eq!(none.read(), json!({ "env": our_traces() }));

        // An empty value is unset, in the shell and in settings: not the developer's, so written over in its place.
        let sandbox = sandbox();
        sandbox.write(&json!({ "env": { "OTEL_TRACES_EXPORTER": "", "OTHER": "1" } }).to_string());
        assert_eq!(
            telemetry(&sandbox.folder).unwrap().theirs,
            Vec::<String>::new()
        );
        assert_eq!(add_trace_variables(&sandbox.folder), Ok(true));
        let env = sandbox.read()["env"].clone();
        assert_eq!(env, env_with_ours(&json!({ "OTHER": "1" })));
        let keys: Vec<&String> = env.as_object().unwrap().keys().take(2).collect();
        assert_eq!(keys, ["OTEL_TRACES_EXPORTER", "OTHER"], "kept in its place");
    }

    #[test]
    fn remove_trace_variables_takes_out_only_guard_locals_and_an_env_it_emptied() {
        let sandbox = sandbox();
        sandbox.write(
            &json!({ "env": env_with_ours(&json!({ "ANTHROPIC_BASE_URL": OURS })), "model": "opus" })
                .to_string(),
        );

        assert_eq!(remove_trace_variables(&sandbox.folder), Ok(true));
        assert_eq!(
            sandbox.read(),
            json!({ "env": { "ANTHROPIC_BASE_URL": OURS }, "model": "opus" })
        );
        assert_eq!(telemetry(&sandbox.folder), Ok(Telemetry::default()));
        assert_eq!(
            remove_trace_variables(&sandbox.folder),
            Ok(false),
            "nothing left"
        );

        sandbox.write(&json!({ "model": "opus", "env": our_traces() }).to_string());
        assert_eq!(remove_trace_variables(&sandbox.folder), Ok(true));
        assert_eq!(sandbox.read(), json!({ "model": "opus" }));
    }

    #[test]
    fn the_developers_own_telemetry_keeps_guard_locals_out_and_is_left_byte_for_byte() {
        // (row, the developer's entries: in `env`, or at the top level, the names it reads as, and whether it sends
        // somewhere of theirs, so needs the switches on)
        let rows = [
            (
                "an OTEL_ exporter",
                json!({ "env": { "OTEL_METRICS_EXPORTER": "otlp" } }),
                ["OTEL_METRICS_EXPORTER"],
                true,
            ),
            (
                "OTLP headers",
                json!({ "env": { "OTEL_EXPORTER_OTLP_HEADERS": "Authorization=Bearer secret-value" } }),
                ["OTEL_EXPORTER_OTLP_HEADERS"],
                false,
            ),
            (
                "the switch, set other than Guard Local's",
                json!({ "env": { "CLAUDE_CODE_ENABLE_TELEMETRY": "true" } }),
                ["CLAUDE_CODE_ENABLE_TELEMETRY"],
                false,
            ),
            (
                "the beta switch, set other than Guard Local's",
                json!({ "env": { "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "0" } }),
                ["CLAUDE_CODE_ENHANCED_TELEMETRY_BETA"],
                false,
            ),
            (
                "otelHeadersHelper",
                json!({ "otelHeadersHelper": "/usr/local/bin/otel-headers" }),
                ["otelHeadersHelper"],
                false,
            ),
        ];
        for (row, theirs, names, sends) in rows {
            // Alone in the file: never added to, byte for byte.
            let sandbox = sandbox();
            let text = theirs.to_string();
            sandbox.write(&text);
            assert_eq!(telemetry(&sandbox.folder).unwrap().theirs, names, "{row}");
            assert_eq!(add_trace_variables(&sandbox.folder), Ok(false), "{row}");
            assert_eq!(remove_trace_variables(&sandbox.folder), Ok(false), "{row}");
            assert_eq!(
                std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
                text,
                "{row}"
            );

            // Beside Guard Local's own: those come out, but for the two switches telemetry sending somewhere of the
            // developer's needs on, and the developer's entry stays as it was.
            let mut both = theirs.clone();
            let env = both
                .as_object_mut()
                .unwrap()
                .entry("env")
                .or_insert_with(|| json!({}));
            *env = env_with_ours(env);
            sandbox.write(&both.to_string());
            let found = telemetry(&sandbox.folder).unwrap();
            assert_eq!(found.theirs, names, "{row}");
            assert!(found.ours_to_take, "{row}");
            assert_eq!(add_trace_variables(&sandbox.folder), Ok(false), "{row}");

            assert_eq!(remove_trace_variables(&sandbox.folder), Ok(true), "{row}");

            let mut kept = theirs.clone();
            if sends {
                let env = kept
                    .as_object_mut()
                    .unwrap()
                    .entry("env")
                    .or_insert_with(|| json!({}));
                let mut switches = json!({
                    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
                    "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
                });
                for (name, value) in env.as_object().unwrap() {
                    switches[name] = value.clone();
                }
                *env = switches;
            }
            assert_eq!(sandbox.read(), kept, "{row}");
        }
    }

    #[test]
    fn the_developers_own_trace_endpoint_keeps_their_entries_whatever_their_values() {
        // Guard Local knows its entries by its endpoint: `1`, `otlp` and `http/json` beside another endpoint are the
        // developer's, so uninstall never takes them.
        let sandbox = sandbox();
        let text = json!({ "env": {
            "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
            "OTEL_TRACES_EXPORTER": "otlp",
            "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL": "http/json",
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "https://otel.example.com/v1/traces",
        } })
        .to_string();
        sandbox.write(&text);

        assert_eq!(
            telemetry(&sandbox.folder),
            Ok(Telemetry {
                all_ours: false,
                ours_to_take: false,
                theirs: vec![
                    "CLAUDE_CODE_ENABLE_TELEMETRY".to_owned(),
                    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT".to_owned(),
                    "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL".to_owned(),
                    "OTEL_TRACES_EXPORTER".to_owned(),
                ],
            })
        );
        assert_eq!(add_trace_variables(&sandbox.folder), Ok(false));
        assert_eq!(remove_trace_variables(&sandbox.folder), Ok(false));
        assert_eq!(
            std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
            text
        );
    }

    #[test]
    fn a_file_whose_env_cannot_be_changed_leaves_the_trace_variables_byte_for_byte_and_says_why() {
        for text in [
            "{\"env\": {\"OTEL_TRACES_EXPORTER\": 1}}",
            "{\"env\": \"OTEL_TRACES_EXPORTER=otlp\"}",
            "[]",
        ] {
            let sandbox = sandbox();
            sandbox.write(text);
            let file = sandbox.paths.claude_settings().display().to_string();

            for result in [
                add_trace_variables(&sandbox.folder),
                remove_trace_variables(&sandbox.folder),
                telemetry(&sandbox.folder).map(|_| true),
            ] {
                let why = result.expect_err(text);
                assert!(why.contains(&file), "{text}: {why}");
            }
            assert_eq!(
                std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
                text
            );
        }
    }

    #[test]
    fn telemetry_names_are_otel_ones_and_claude_codes_two_switches() {
        for name in [
            "OTEL_EXPORTER_OTLP_HEADERS",
            "OTEL_TRACES_EXPORTER",
            "OTEL_LOG_USER_PROMPTS",
            "CLAUDE_CODE_ENABLE_TELEMETRY",
            "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA",
            "ENABLE_ENHANCED_TELEMETRY_BETA",
        ] {
            assert!(is_telemetry_name(name), "{name}");
        }
        for name in [
            "OTEL",
            "otel_traces_exporter",
            "ANTHROPIC_BASE_URL",
            "DISABLE_TELEMETRY",
            "MY_OTEL_X",
        ] {
            assert!(!is_telemetry_name(name), "{name}");
        }
    }

    #[test]
    fn guard_locals_own_values_are_theirs_unless_guard_locals_endpoint_is_beside_them() {
        let endpoint = (TRACES_ENDPOINT, "http://127.0.0.1:8898/v1/traces");
        // (vars) → the developer's names
        type Row<'a> = (&'a [(&'a str, &'a str)], &'a [&'a str]);
        let rows: [Row; 6] = [
            (
                &[("OTEL_TRACES_EXPORTER", "console")],
                &["OTEL_TRACES_EXPORTER"],
            ),
            (
                &[
                    ("CLAUDE_CODE_ENABLE_TELEMETRY", "1"),
                    ("OTEL_TRACES_EXPORTER", "otlp"),
                ],
                &["CLAUDE_CODE_ENABLE_TELEMETRY", "OTEL_TRACES_EXPORTER"],
            ),
            (
                &[
                    ("OTEL_TRACES_EXPORTER", "otlp"),
                    ("CLAUDE_CODE_ENABLE_TELEMETRY", "1"),
                    endpoint,
                ],
                &[],
            ),
            (
                &[
                    ("OTEL_TRACES_EXPORTER", "otlp"),
                    ("OTEL_EXPORTER_OTLP_HEADERS", "x=1"),
                    endpoint,
                ],
                &["OTEL_EXPORTER_OTLP_HEADERS"],
            ),
            (
                &[("OTEL_TRACES_EXPORTER", ""), ("OTEL_METRICS_EXPORTER", "")],
                &[],
            ),
            (
                &[
                    ("ANTHROPIC_BASE_URL", "http://127.0.0.1:8787"),
                    ("PATH", "/usr/bin"),
                ],
                &[],
            ),
        ];
        for (vars, names) in rows {
            assert_eq!(theirs(vars), names, "{vars:?}");
        }
    }

    #[test]
    fn telemetry_of_the_developers_own_added_beside_guard_locals_keeps_the_switches_it_needs_on() {
        // The developer's metrics need both switches on, which Guard Local's entries already set: taking those out
        // would turn their telemetry off. Only the trace-only entries come out.
        let sandbox = sandbox();
        let theirs = json!({
            "OTEL_METRICS_EXPORTER": "otlp",
            "OTEL_EXPORTER_OTLP_ENDPOINT": "https://otel.example.com",
        });
        sandbox.write(&json!({ "env": env_with_ours(&theirs) }).to_string());

        assert_eq!(remove_trace_variables(&sandbox.folder), Ok(true));

        assert_eq!(
            sandbox.read(),
            json!({ "env": {
                "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
                "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
                "OTEL_METRICS_EXPORTER": "otlp",
                "OTEL_EXPORTER_OTLP_ENDPOINT": "https://otel.example.com",
            } })
        );
        let left = telemetry(&sandbox.folder).unwrap();
        assert!(!left.ours_to_take, "{left:?}");
        assert_eq!(add_trace_variables(&sandbox.folder), Ok(false));
    }

    #[test]
    fn the_switches_stay_only_beside_an_exporter_or_endpoint_of_the_developers_own() {
        // (the developer's entries beside Guard Local's, whether the switches stay): only telemetry that sends
        // somewhere of theirs needs them on (#1109). An exporter or headers alone are rows of
        // `the_developers_own_telemetry_keeps_guard_locals_out_and_is_left_byte_for_byte`.
        let rows = [
            (json!({ "OTEL_METRICS_EXPORTER": "none" }), false),
            (
                json!({ "OTEL_EXPORTER_OTLP_ENDPOINT": "https://otel.example.com" }),
                true,
            ),
            (
                json!({ "OTEL_METRICS_EXPORTER": "console", "OTEL_LOG_USER_PROMPTS": "1" }),
                true,
            ),
            // Empty: unset, so not theirs at all, and it sends nothing of theirs.
            (json!({ "OTEL_EXPORTER_OTLP_ENDPOINT": "" }), false),
        ];
        for (theirs, kept) in rows {
            let sandbox = sandbox();
            sandbox.write(&json!({ "env": env_with_ours(&theirs) }).to_string());

            assert_eq!(
                remove_trace_variables(&sandbox.folder),
                Ok(true),
                "{theirs}"
            );

            let mut left = theirs.clone();
            if kept {
                left["CLAUDE_CODE_ENABLE_TELEMETRY"] = json!("1");
                left["CLAUDE_CODE_ENHANCED_TELEMETRY_BETA"] = json!("1");
            }
            assert_eq!(sandbox.read(), json!({ "env": left }), "{theirs}");
        }
    }

    #[test]
    fn a_file_the_base_url_cannot_be_read_from_says_why_naming_it() {
        for text in NOT_OURS_TO_REWRITE {
            let sandbox = sandbox();
            sandbox.write(text);

            let why = base_url(&sandbox.folder).unwrap_err();
            assert!(why.contains("settings.json"), "{text}: {why}");
            assert!(add_base_url(&sandbox.folder).is_err(), "{text}");
            assert_eq!(
                std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
                text
            );
        }
    }
}
