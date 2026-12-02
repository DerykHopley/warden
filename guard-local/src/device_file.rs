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
}
