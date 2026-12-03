//! `device.json`: what `login` linked this laptop as (the Device id, its kind and its Team), never the token. `status`
//! reads it to know the laptop is linked, then asks Warden for the kind it holds; nothing writes Warden's kind back.

use std::io::{self, Write};

use serde::{Deserialize, Serialize};

use crate::device_api::DeviceKind;
use crate::paths::Paths;

/// What `login` linked this laptop as, kept in `device.json`. Never the token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkedDevice {
    pub device_id: String,
    pub kind: DeviceKind,
    pub team: String,
    /// The origin of the `ANTHROPIC_BASE_URL` set in the shell `login` ran in (`model_path::shell_base_url`), or `set
    /// (not a URL)`; `None` when there was none, and in a `device.json` from before Guard Local kept it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell_base_url: Option<String>,
}

impl LinkedDevice {
    /// The linked Device, or `None` when there's no `device.json`. `Err` says why it can't be read.
    pub fn load(paths: &Paths) -> Result<Option<LinkedDevice>, String> {
        let file = paths.device_file();
        let text = match std::fs::read_to_string(&file) {
            Ok(text) => text,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("couldn't read {}: {error}", file.display())),
        };
        serde_json::from_str(&text)
            .map(Some)
            .map_err(|error| format!("{} isn't one Guard Local wrote: {error}", file.display()))
    }

    /// Writes `device.json` whole (a new file, mode 0600, moved into place), replacing the one there.
    pub fn save(&self, paths: &Paths) -> io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::create_dir_all(paths.state_dir())?;
        let file = paths.device_file();
        let new = file.with_extension("json.new");
        let _ = std::fs::remove_file(&new);
        let mut text = serde_json::to_string_pretty(self).map_err(io::Error::other)?;
        text.push('\n');
        let mut writer = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&new)?;
        writer.write_all(text.as_bytes())?;
        writer.sync_all()?;
        std::fs::rename(&new, &file)
    }
}

/// The kind in GLOSSARY's words: `Company` or `Personal`.
pub fn kind_name(kind: DeviceKind) -> &'static str {
    match kind {
        DeviceKind::Company => "Company",
        DeviceKind::Personal => "Personal",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_json_that_is_not_json_is_an_error_naming_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        assert_eq!(LinkedDevice::load(&paths), Ok(None));
        std::fs::create_dir_all(paths.state_dir()).unwrap();
        std::fs::write(paths.device_file(), "not json").unwrap();
        let error = LinkedDevice::load(&paths).unwrap_err();
        assert!(error.contains("device.json"), "{error}");
    }

    #[test]
    fn a_device_json_from_before_the_shell_base_url_loads_with_none() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        std::fs::create_dir_all(paths.state_dir()).unwrap();
        std::fs::write(
            paths.device_file(),
            r#"{"device_id": "dev_1", "kind": "company", "team": "org_1"}"#,
        )
        .unwrap();
        let device = LinkedDevice::load(&paths).unwrap().unwrap();
        assert_eq!(device.shell_base_url, None);
    }

    #[test]
    fn the_shell_base_url_is_kept_and_read_back_and_left_out_when_there_is_none() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        let mut device = LinkedDevice {
            device_id: "dev_1".to_owned(),
            kind: DeviceKind::Company,
            team: "org_1".to_owned(),
            shell_base_url: Some("http://127.0.0.1:8787".to_owned()),
        };
        device.save(&paths).unwrap();
        assert_eq!(LinkedDevice::load(&paths), Ok(Some(device.clone())));
        device.shell_base_url = None;
        device.save(&paths).unwrap();
        let text = std::fs::read_to_string(paths.device_file()).unwrap();
        assert!(!text.contains("shell_base_url"), "{text}");
    }
}
