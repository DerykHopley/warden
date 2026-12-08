//! A laptop under a temp root, for the `report` and `reporter` tests: the root Guard Local reads (`Paths`), a file
//! standing in for Guard Local's binary beside it, and Claude Code's `.claude.json`.

use std::path::{Path, PathBuf};

use crate::device_api::DeviceKind;
use crate::device_file::LinkedDevice;
use crate::paths::Paths;

/// Two org UUIDs: a profile's allowed org, and one outside it.
pub const ORG_A: &str = "0f1e2d3c-4b5a-4968-8776-655443322110";
pub const ORG_B: &str = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";

/// The SHA-256 of "abc" (FIPS 180-2's example): what the stand-in binary hashes to.
pub const ABC_SHA256: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

pub struct TempLaptop {
    /// The temp folder: the root (`home`) and the binary are inside it.
    pub dir: tempfile::TempDir,
    pub paths: Paths,
}

impl TempLaptop {
    /// A root with nothing of Claude Code's in it, and the binary holding "abc".
    pub fn new() -> TempLaptop {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().join("home")).unwrap();
        std::fs::create_dir_all(paths.root()).unwrap();
        let laptop = TempLaptop { dir, paths };
        std::fs::write(laptop.binary(), "abc").unwrap();
        laptop
    }

    /// Claude Code signed in to `org`, with fields beside it Guard Local must never read.
    pub fn signed_in_to(org: &str) -> TempLaptop {
        let laptop = TempLaptop::new();
        laptop.claude_json(&format!(
            r#"{{"oauthAccount":{{"emailAddress":"ada@example.com","organizationUuid":"{org}"}},"numStartups":3}}"#
        ));
        laptop
    }

    pub fn claude_json(&self, text: &str) {
        std::fs::write(self.paths.claude_json(), text).unwrap();
    }

    /// Routes the Claude Code settings folder `dir`, as a login with `CLAUDE_CONFIG_DIR` set to it would: keeps the
    /// rest of `device.json`, or links a Company device when there's none.
    pub fn route(&self, dir: &Path) {
        let mut device = LinkedDevice::load(&self.paths)
            .unwrap()
            .unwrap_or_else(|| LinkedDevice {
                device_id: "dev_1".to_owned(),
                kind: DeviceKind::Company,
                team: "team_1".to_owned(),
                shell_base_url: None,
                claude_config_dir: None,
                shell_telemetry: Some(Vec::new()),
            });
        device.claude_config_dir = Some(dir.to_path_buf());
        device.save(&self.paths).unwrap();
    }

    /// The stand-in for Guard Local's running binary.
    pub fn binary(&self) -> PathBuf {
        self.dir.path().join("guard-local")
    }
}
