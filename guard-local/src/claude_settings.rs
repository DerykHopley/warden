//! Claude Code's user settings (`<root>/.claude/settings.json`): `login` adds Guard Local's command hook for each
//! event `guard-local hook` sends to Warden, and `uninstall` takes it out again, keeping everything else in the file.

use std::fs::{self, OpenOptions, Permissions};
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

use serde_json::{Map, Value, json};

use crate::paths::Paths;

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

/// Adds Guard Local's hook, running `binary hook`, for each of `EVENTS`, in place of any it added before. `Err` says
/// why the file was left as it is, naming it.
pub fn add(paths: &Paths, binary: &Path) -> Result<(), String> {
    let file = paths.claude_settings();
    let binary = binary.to_str().ok_or_else(|| {
        format!(
            "Guard Local's own path {} isn't UTF-8, so it can't be written in {}",
            binary.display(),
            file.display()
        )
    })?;
    let hook =
        json!({ "type": "command", "command": command_for(binary), "timeout": TIMEOUT_SECONDS });
    let mut settings = read(&file)?.unwrap_or_default();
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
    write(&file, &settings)
}

/// Takes out Guard Local's hook, and says whether there was any. `Err` says why the file was left as it is, naming it.
pub fn remove(paths: &Paths) -> Result<bool, String> {
    let file = paths.claude_settings();
    let Some(mut settings) = read(&file)? else {
        return Ok(false);
    };
    if !take_ours(&mut settings) {
        return Ok(false);
    }
    if settings
        .get("hooks")
        .and_then(Value::as_object)
        .is_some_and(Map::is_empty)
    {
        settings.shift_remove("hooks");
    }
    write(&file, &settings)?;
    Ok(true)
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

/// The settings, or `None` when there's no file. `Err` for a file Guard Local won't rewrite: one it can't read, one
/// that isn't a JSON object, or one whose `hooks` isn't an object of lists as Claude Code writes it.
fn read(file: &Path) -> Result<Option<Settings>, String> {
    let text = match fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("couldn't read {}: {error}", file.display())),
    };
    let settings = match serde_json::from_str(&text) {
        Ok(Value::Object(settings)) => settings,
        Ok(_) => return Err(format!("{} isn't a JSON object", file.display())),
        Err(error) => return Err(format!("{} isn't JSON ({error})", file.display())),
    };
    match settings.get("hooks") {
        None => Ok(Some(settings)),
        Some(Value::Object(events)) if events.values().all(Value::is_array) => Ok(Some(settings)),
        Some(_) => Err(format!(
            "{}'s \"hooks\" isn't an object of lists, as Claude Code writes it",
            file.display()
        )),
    }
}

/// Writes the settings whole: a new file with the old one's mode, moved into place. Through a link (a dotfiles
/// manager's), the file it points at is the one written, so the link stays.
fn write(file: &Path, settings: &Settings) -> Result<(), String> {
    let failed = |error: io::Error| format!("couldn't write {}: {error}", file.display());
    let target = fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
    let mode = fs::metadata(&target)
        .map(|metadata| metadata.permissions().mode() & 0o7777)
        .unwrap_or(NEW_FILE_MODE);
    let mut name = target.file_name().unwrap_or_default().to_os_string();
    name.push(".new");
    let new = target.with_file_name(name);
    let mut text =
        serde_json::to_string_pretty(settings).map_err(|error| failed(io::Error::other(error)))?;
    text.push('\n');
    let written = (|| {
        fs::create_dir_all(target.parent().unwrap_or(Path::new("/")))?;
        let _ = fs::remove_file(&new);
        let mut writer = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&new)?;
        // The umask narrows the mode `open` gives; this doesn't.
        writer.set_permissions(Permissions::from_mode(mode))?;
        writer.write_all(text.as_bytes())?;
        writer.sync_all()?;
        fs::rename(&new, &target)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&new);
    }
    written.map_err(failed)
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use serde_json::{Value, json};

    use super::*;

    struct Sandbox {
        _dir: tempfile::TempDir,
        paths: Paths,
    }

    fn sandbox() -> Sandbox {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().join("home")).unwrap();
        std::fs::create_dir_all(paths.root()).unwrap();
        Sandbox { _dir: dir, paths }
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

        add(&sandbox.paths, Path::new(BINARY)).unwrap();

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
        add(&sandbox.paths, Path::new(binary)).unwrap();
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
        add(&sandbox.paths, Path::new("/old/place/guard-local")).unwrap();

        add(&sandbox.paths, Path::new(BINARY)).unwrap();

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

        add(&sandbox.paths, Path::new(BINARY)).unwrap();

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

            add(&sandbox.paths, Path::new(BINARY)).unwrap();
            assert_eq!(
                std::fs::metadata(&file).unwrap().permissions().mode() & 0o7777,
                mode,
                "add {mode:o}"
            );
            remove(&sandbox.paths).unwrap();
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

        add(&sandbox.paths, Path::new(BINARY)).unwrap();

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

            let why = add(&sandbox.paths, Path::new(BINARY)).unwrap_err();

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
        add(&sandbox.paths, Path::new(BINARY)).unwrap();

        assert_eq!(remove(&sandbox.paths), Ok(true));

        assert_eq!(
            sandbox.read(),
            json!({
                "permissions": { "allow": ["Bash(ls:*)"] },
                "hooks": { "PostToolUse": [other_tool()], "Stop": [] }
            })
        );
        assert_eq!(
            remove(&sandbox.paths),
            Ok(false),
            "nothing left to take out"
        );
    }

    #[test]
    fn remove_keeps_another_hook_that_shares_a_group_with_guard_locals() {
        let sandbox = sandbox();
        let shared = json!({ "matcher": "*", "hooks": [ours(BINARY), { "type": "command", "command": "logger" }] });
        sandbox.write(&json!({ "hooks": { "PostToolUse": [shared] } }).to_string());

        assert_eq!(remove(&sandbox.paths), Ok(true));

        assert_eq!(
            sandbox.read(),
            json!({ "hooks": { "PostToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "logger" }] }] } })
        );
    }

    #[test]
    fn remove_with_only_guard_locals_hook_leaves_the_file_without_hooks() {
        let sandbox = sandbox();
        add(&sandbox.paths, Path::new(BINARY)).unwrap();

        assert_eq!(remove(&sandbox.paths), Ok(true));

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

        assert_eq!(remove(&sandbox.paths), Ok(false));
        assert_eq!(sandbox.read()["hooks"]["SessionStart"][0]["hooks"], others);
    }

    #[test]
    fn remove_leaves_a_file_that_is_not_a_json_object_byte_for_byte() {
        for text in NOT_OURS_TO_REWRITE {
            let sandbox = sandbox();
            sandbox.write(text);

            let why = remove(&sandbox.paths).unwrap_err();

            assert_eq!(
                std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
                text
            );
            assert!(why.contains("settings.json"), "{text}: {why}");
        }
    }

    #[test]
    fn remove_with_no_settings_file_has_nothing_to_take_out_and_writes_nothing() {
        let sandbox = sandbox();
        assert_eq!(remove(&sandbox.paths), Ok(false));
        assert!(!sandbox.paths.claude_dir().exists());
    }
}
