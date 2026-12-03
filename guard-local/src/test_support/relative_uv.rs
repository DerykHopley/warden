//! An executable `uv` named by a path relative to the working folder, as a hand-edited `config.json` might record
//! it: `is_executable` finds it from here, but a service running from another folder wouldn't.

use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;

pub struct RelativeUv {
    /// The temp folder holding it, under the crate's `target/` (git-ignored), so it's reachable from the tests'
    /// working folder, the crate's own.
    _dir: tempfile::TempDir,
    /// `target/<temp>/uv`, relative to the working folder.
    pub path: PathBuf,
}

pub fn relative_uv() -> RelativeUv {
    let here = std::env::current_dir().unwrap();
    let target = here.join("target");
    std::fs::create_dir_all(&target).unwrap();
    let dir = tempfile::Builder::new().tempdir_in(&target).unwrap();
    let path = dir.path().strip_prefix(&here).unwrap().join("uv");
    std::fs::write(&path, "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(path.is_relative(), "{}", path.display());
    assert!(
        crate::safeagents::is_executable(&path),
        "{}",
        path.display()
    );
    RelativeUv { _dir: dir, path }
}
