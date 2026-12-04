//! Every path Guard Local reads or writes, built from one root (spec #562, Q7), so a test can point it at a sandbox.

use std::ffi::OsString;
use std::fmt;
use std::path::{Path, PathBuf};

/// The variable that moves the root away from `$HOME`.
pub const ROOT_VAR: &str = "GUARD_LOCAL_ROOT";

/// The launchd label, and the plist's file name without `.plist`.
pub const LAUNCHD_LABEL: &str = "dev.warden.guard-local";

/// The systemd user unit's name.
pub const SYSTEMD_UNIT: &str = "guard-local.service";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Paths {
    root: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathsError {
    /// Neither `GUARD_LOCAL_ROOT` nor `HOME` is set (or both are empty).
    NoRoot,
    /// The root isn't absolute: a service manager runs the binary from elsewhere, so a relative root would move.
    Relative(PathBuf),
}

impl fmt::Display for PathsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PathsError::NoRoot => write!(
                f,
                "neither {ROOT_VAR} nor HOME is set, so Guard Local has no folder to keep its files in. \
                 Set HOME (or {ROOT_VAR}) and run it again."
            ),
            PathsError::Relative(root) => write!(
                f,
                "the root folder {} isn't an absolute path. Set {ROOT_VAR} (or HOME) to an absolute path and run it again.",
                root.display()
            ),
        }
    }
}

impl std::error::Error for PathsError {}

impl Paths {
    /// The root from `GUARD_LOCAL_ROOT`, else `HOME`; an empty value counts as unset.
    pub fn from_vars(root: Option<OsString>, home: Option<OsString>) -> Result<Paths, PathsError> {
        let chosen = [root, home]
            .into_iter()
            .flatten()
            .find(|value| !value.is_empty())
            .ok_or(PathsError::NoRoot)?;
        Paths::at(PathBuf::from(chosen))
    }

    /// The root from this process's environment.
    pub fn from_env() -> Result<Paths, PathsError> {
        Paths::from_vars(std::env::var_os(ROOT_VAR), std::env::var_os("HOME"))
    }

    pub fn at(root: PathBuf) -> Result<Paths, PathsError> {
        if root.is_absolute() {
            Ok(Paths { root })
        } else {
            Err(PathsError::Relative(root))
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn config_dir(&self) -> PathBuf {
        self.root.join(".config/guard-local")
    }

    /// The config file, holding the Warden URL.
    pub fn config_file(&self) -> PathBuf {
        self.config_dir().join("config.json")
    }

    pub fn state_dir(&self) -> PathBuf {
        self.root.join(".local/state/guard-local")
    }

    /// The lock `service install` and `service uninstall` hold while they run, so two can't run at once, and `login`
    /// while it changes Claude Code's settings.
    pub fn lock_file(&self) -> PathBuf {
        self.state_dir().join("install.lock")
    }

    /// The service's log, where launchd writes its output (systemd keeps it in the journal).
    pub fn log_file(&self) -> PathBuf {
        self.state_dir().join("guard-local.log")
    }

    /// What `guard-local login` linked this laptop as: the Device id, its kind and its Team. Never the token.
    pub fn device_file(&self) -> PathBuf {
        self.state_dir().join("device.json")
    }

    /// The Laptop profile's allowed orgs as `guard-local hook` last read them from Warden, and when (mode 0600).
    pub fn allowed_orgs_file(&self) -> PathBuf {
        self.state_dir().join("allowed-orgs.json")
    }

    /// When Warden last refused this Device's token (401 or 403), so `guard-local hook` asks it nothing for a while
    /// (mode 0600).
    pub fn refused_file(&self) -> PathBuf {
        self.state_dir().join("refused.json")
    }

    /// SafeAgents' install, uv's cache and Python, its journal and its health, which `run` keeps (slice 15a).
    pub fn safeagents_dir(&self) -> PathBuf {
        self.state_dir().join("safeagents")
    }

    /// The default folder's `.claude.json`, whose `oauthAccount.organizationUuid` is its login's org (recommendation
    /// 9). Guard Local reads a folder's own (`ClaudeFolder::claude_json`).
    pub fn claude_json(&self) -> PathBuf {
        self.root.join(".claude.json")
    }

    /// Claude Code's default settings folder, when `CLAUDE_CONFIG_DIR` doesn't name another.
    pub fn claude_dir(&self) -> PathBuf {
        self.root.join(".claude")
    }

    /// The default folder's user settings. Guard Local changes the routed folder's (`ClaudeFolder`).
    pub fn claude_settings(&self) -> PathBuf {
        self.claude_dir().join("settings.json")
    }

    /// Claude Code's default settings folder, `<root>/.claude`, with its `.claude.json` beside it in the root.
    pub fn default_claude_folder(&self) -> ClaudeFolder {
        ClaudeFolder {
            dir: self.claude_dir(),
            json: self.claude_json(),
            from_config_dir: false,
        }
    }

    /// The settings folder `CLAUDE_CONFIG_DIR` named at login (`config_dir`, absolute), with its `.claude.json` inside
    /// it, as Claude Code keeps it there; the default folder for `None`.
    pub fn claude_folder(&self, config_dir: Option<&Path>) -> ClaudeFolder {
        match config_dir {
            Some(dir) => ClaudeFolder {
                dir: dir.to_path_buf(),
                json: dir.join(".claude.json"),
                from_config_dir: true,
            },
            None => self.default_claude_folder(),
        }
    }

    pub fn systemd_unit(&self) -> PathBuf {
        self.root.join(".config/systemd/user").join(SYSTEMD_UNIT)
    }

    pub fn launchd_plist(&self) -> PathBuf {
        self.root
            .join("Library/LaunchAgents")
            .join(format!("{LAUNCHD_LABEL}.plist"))
    }
}

/// The variable Claude Code reads its settings folder from.
pub const CLAUDE_CONFIG_DIR: &str = "CLAUDE_CONFIG_DIR";

/// A Claude Code settings folder: the one `login` routed (`device_file::routed_claude_folder`), whose `settings.json`
/// holds Guard Local's hook and base URL, and whose `.claude.json` holds Claude Code's login.
///
/// `==` compares the paths as written; to ask whether two are one folder on disk, use [`ClaudeFolder::same_as`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeFolder {
    dir: PathBuf,
    json: PathBuf,
    from_config_dir: bool,
}

impl ClaudeFolder {
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Its user settings, where `login` adds Guard Local's hook and `uninstall` takes it out.
    pub fn settings(&self) -> PathBuf {
        self.dir.join("settings.json")
    }

    /// Its `.claude.json`: with the folder, how Guard Local tells Claude Code is installed, and where its login's org
    /// is.
    pub fn claude_json(&self) -> &Path {
        &self.json
    }

    /// Whether `CLAUDE_CONFIG_DIR` named it at login, rather than it being the default.
    pub fn from_config_dir(&self) -> bool {
        self.from_config_dir
    }

    /// Whether `other` is this folder on disk, however either path is written (a symlink in it, a `..`): their
    /// canonical paths are equal. When either can't be resolved (it isn't on disk, or can't be read), they're compared
    /// as written.
    pub fn same_as(&self, other: &ClaudeFolder) -> bool {
        match (
            std::fs::canonicalize(&self.dir),
            std::fs::canonicalize(&other.dir),
        ) {
            (Ok(mine), Ok(theirs)) => mine == theirs,
            _ => self.dir == other.dir,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os(value: &str) -> Option<OsString> {
        Some(OsString::from(value))
    }

    #[test]
    fn the_root_defaults_to_home() {
        let paths = Paths::from_vars(None, os("/home/ada")).unwrap();
        assert_eq!(paths.root(), Path::new("/home/ada"));
    }

    #[test]
    fn guard_local_root_wins_over_home() {
        let paths = Paths::from_vars(os("/tmp/sandbox"), os("/home/ada")).unwrap();
        assert_eq!(paths.root(), Path::new("/tmp/sandbox"));
    }

    #[test]
    fn an_empty_guard_local_root_falls_back_to_home() {
        let paths = Paths::from_vars(os(""), os("/home/ada")).unwrap();
        assert_eq!(paths.root(), Path::new("/home/ada"));
    }

    #[test]
    fn with_neither_set_it_names_both() {
        for (root, home) in [(None, None), (os(""), os("")), (None, os(""))] {
            let error = Paths::from_vars(root, home).unwrap_err();
            assert_eq!(error, PathsError::NoRoot);
            let message = error.to_string();
            assert!(message.contains("GUARD_LOCAL_ROOT"), "{message}");
            assert!(message.contains("HOME"), "{message}");
        }
    }

    #[test]
    fn a_relative_root_is_refused() {
        let error = Paths::from_vars(os("sandbox"), None).unwrap_err();
        assert_eq!(error, PathsError::Relative(PathBuf::from("sandbox")));
    }

    #[test]
    fn every_path_is_under_the_root() {
        let paths = Paths::from_vars(os("/r"), None).unwrap();
        assert_eq!(paths.config_dir(), Path::new("/r/.config/guard-local"));
        assert_eq!(
            paths.config_file(),
            Path::new("/r/.config/guard-local/config.json")
        );
        assert_eq!(paths.state_dir(), Path::new("/r/.local/state/guard-local"));
        assert_eq!(
            paths.lock_file(),
            Path::new("/r/.local/state/guard-local/install.lock")
        );
        assert_eq!(
            paths.log_file(),
            Path::new("/r/.local/state/guard-local/guard-local.log")
        );
        assert_eq!(
            paths.device_file(),
            Path::new("/r/.local/state/guard-local/device.json")
        );
        assert_eq!(
            paths.allowed_orgs_file(),
            Path::new("/r/.local/state/guard-local/allowed-orgs.json")
        );
        assert_eq!(
            paths.refused_file(),
            Path::new("/r/.local/state/guard-local/refused.json")
        );
        assert_eq!(
            paths.safeagents_dir(),
            Path::new("/r/.local/state/guard-local/safeagents")
        );
        assert_eq!(
            paths.systemd_unit(),
            Path::new("/r/.config/systemd/user/guard-local.service")
        );
        assert_eq!(
            paths.launchd_plist(),
            Path::new("/r/Library/LaunchAgents/dev.warden.guard-local.plist")
        );
        assert_eq!(paths.claude_json(), Path::new("/r/.claude.json"));
        assert_eq!(paths.claude_dir(), Path::new("/r/.claude"));
        assert_eq!(
            paths.claude_settings(),
            Path::new("/r/.claude/settings.json")
        );
    }

    #[test]
    fn the_default_folder_keeps_claude_json_in_the_root_and_a_named_one_inside_it() {
        let paths = Paths::from_vars(os("/r"), None).unwrap();
        let default = paths.claude_folder(None);
        assert_eq!(default, paths.default_claude_folder());
        assert_eq!(default.dir(), Path::new("/r/.claude"));
        assert_eq!(default.settings(), Path::new("/r/.claude/settings.json"));
        assert_eq!(default.claude_json(), Path::new("/r/.claude.json"));
        assert!(!default.from_config_dir());

        let named = paths.claude_folder(Some(Path::new("/work/.claude-work")));
        assert_eq!(named.dir(), Path::new("/work/.claude-work"));
        assert_eq!(
            named.settings(),
            Path::new("/work/.claude-work/settings.json")
        );
        assert_eq!(
            named.claude_json(),
            Path::new("/work/.claude-work/.claude.json")
        );
        assert!(named.from_config_dir());
    }

    #[test]
    fn a_folder_not_on_disk_is_compared_as_written() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        let missing = paths.claude_folder(Some(&dir.path().join(".claude-gone")));
        let other = paths.claude_folder(Some(&dir.path().join(".claude-other")));
        assert!(missing.same_as(&missing));
        assert!(!missing.same_as(&other));
        assert!(!other.same_as(&missing));
    }

    #[test]
    fn a_folder_and_a_symlink_to_it_are_the_same_folder() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        let real = dir.path().join(".claude-work");
        std::fs::create_dir(&real).unwrap();
        let link = dir.path().join(".claude-link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let real = paths.claude_folder(Some(&real));
        let link = paths.claude_folder(Some(&link));
        assert!(real.same_as(&link));
        assert!(link.same_as(&real));
    }
}
