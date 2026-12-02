//! The config file `service install` writes: the Warden URL, and the `uv` SafeAgents is installed with.

use std::io;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::origin::Origin;
use crate::paths::Paths;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Config {
    pub warden_url: Origin,
    /// The absolute path of the `uv` `service install` found, which installs SafeAgents; `None` when it found none.
    /// A config written before SafeAgents has no `uv`, and loads with `None`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uv: Option<PathBuf>,
}

/// The config, or `None` when there's no config file. Each error names the file.
pub fn load(paths: &Paths) -> io::Result<Option<Config>> {
    let file = paths.config_file();
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(io::Error::new(
                error.kind(),
                format!("couldn't read {}: {error}", file.display()),
            ));
        }
    };
    serde_json::from_str(&text).map(Some).map_err(|error| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{} isn't a Guard Local config: {error}", file.display()),
        )
    })
}

/// Whether `load`'s error means Guard Local isn't set up (a config that isn't one, a folder where it goes, or a
/// file it may not read), so trying again wouldn't help. Any other error (EIO, too many open files) may pass.
pub fn means_not_set_up(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::InvalidData | io::ErrorKind::IsADirectory | io::ErrorKind::PermissionDenied
    )
}

/// What `run` and `login` say to do when there's no config.
pub const INSTALL_HINT: &str = "Run `guard-local service install --warden-url <url>` (the install command from \
                                Warden runs it for you).";

/// Why there's no config to work with. Each message is the line for the person.
#[derive(Debug, PartialEq, Eq)]
pub enum Unusable {
    /// Not set up here (no config, or one that isn't one): trying again won't help, installing will.
    NotSetUp(String),
    /// A config that couldn't be read for a reason that may pass (EIO, too many open files).
    Unreadable(String),
}

impl Unusable {
    pub fn message(self) -> String {
        match self {
            Unusable::NotSetUp(message) | Unusable::Unreadable(message) => message,
        }
    }
}

/// The config, or why there's none to work with: "not set up", naming the install command, when there's no config or
/// one that isn't one.
pub fn load_or_not_set_up(paths: &Paths) -> Result<Config, Unusable> {
    match load(paths) {
        Ok(Some(config)) => Ok(config),
        Ok(None) => Err(Unusable::NotSetUp(format!(
            "not set up: there's no config at {}. {INSTALL_HINT}",
            paths.config_file().display()
        ))),
        Err(error) if means_not_set_up(&error) => Err(Unusable::NotSetUp(format!(
            "not set up: {error}. {INSTALL_HINT}"
        ))),
        Err(error) => Err(Unusable::Unreadable(error.to_string())),
    }
}

/// Writes the config, making its folder first; replaces an older one.
pub fn save(paths: &Paths, config: &Config) -> io::Result<()> {
    std::fs::create_dir_all(paths.config_dir())?;
    let mut text = serde_json::to_string_pretty(config).map_err(io::Error::other)?;
    text.push('\n');
    std::fs::write(paths.config_file(), text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_config_loads_back() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        assert_eq!(load(&paths).unwrap(), None);
        let config = Config {
            warden_url: crate::origin::parse_origin("https://warden.test").unwrap(),
            uv: Some(PathBuf::from("/home/ada/.local/bin/uv")),
        };
        save(&paths, &config).unwrap();
        assert_eq!(load(&paths).unwrap(), Some(config));
    }

    #[test]
    fn a_config_without_uv_loads_with_none() {
        // A config.json written before SafeAgents (slice 15a) has no `uv`.
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        std::fs::create_dir_all(paths.config_dir()).unwrap();
        std::fs::write(
            paths.config_file(),
            "{\"warden_url\": \"https://warden.test\"}\n",
        )
        .unwrap();
        let config = load(&paths).unwrap().unwrap();
        assert_eq!(config.uv, None);
        assert_eq!(config.warden_url.to_string(), "https://warden.test");
    }

    #[test]
    fn a_config_that_is_not_json_is_an_error_naming_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        std::fs::create_dir_all(paths.config_dir()).unwrap();
        std::fs::write(paths.config_file(), "not json").unwrap();
        let error = load(&paths).unwrap_err();
        assert!(error.to_string().contains("config.json"), "{error}");
        assert!(means_not_set_up(&error), "{error}");
    }

    #[test]
    fn a_config_without_a_warden_url_is_not_set_up() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        std::fs::create_dir_all(paths.config_dir()).unwrap();
        std::fs::write(paths.config_file(), "{}").unwrap();
        let error = load(&paths).unwrap_err();
        assert!(means_not_set_up(&error), "{error}");
    }

    #[test]
    fn a_config_that_cannot_be_read_is_an_error_naming_the_file() {
        // A folder where the file goes can't be read even as root, unlike a file without read permission.
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        std::fs::create_dir_all(paths.config_file()).unwrap();
        let error = load(&paths).unwrap_err();
        assert!(error.to_string().contains("config.json"), "{error}");
        assert!(means_not_set_up(&error), "{error}");
    }

    #[test]
    fn a_config_without_read_permission_is_not_set_up() {
        // EACCES stays until someone changes the file's mode: restarting the service wouldn't help (#684 verify).
        let error = io::Error::from_raw_os_error(libc::EACCES);
        assert!(means_not_set_up(&error), "{error}");
    }

    #[test]
    fn an_error_that_may_pass_is_not_not_set_up() {
        for code in [libc::EIO, libc::EMFILE] {
            let error = io::Error::from_raw_os_error(code);
            assert!(!means_not_set_up(&error), "{error}");
        }
    }
}
