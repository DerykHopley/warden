//! An executable `uv` named by a path relative to the working folder, as a hand-edited `config.json` might record
//! it: `is_executable` finds it from here, but a service running from another folder wouldn't.

use std::path::{Component, Path, PathBuf};

pub struct RelativeUv {
    /// The temp folder holding it, in the system's temp folder, so a test run leaves nothing in the checkout (#965),
    /// and a killed one leaves it there, never in the checkout.
    _dir: tempfile::TempDir,
    /// One `..` for each part of the working folder's real path, then the temp folder's path and `uv`: from `/work`
    /// (under `cargo.sh`), `../tmp/.tmpXXXX/uv`.
    pub path: PathBuf,
}

pub fn relative_uv() -> RelativeUv {
    let dir = tempfile::tempdir().unwrap();
    // `..` climbs the real path, so count the real path's parts.
    let here = std::env::current_dir().unwrap().canonicalize().unwrap();
    let to_root: PathBuf = here
        .components()
        .filter(|part| matches!(part, Component::Normal(_)))
        .map(|_| Component::ParentDir)
        .collect();
    let path = to_root
        .join(dir.path().strip_prefix(Path::new("/")).unwrap())
        .join("uv");
    super::executable(&path, "#!/bin/sh\n");
    assert!(path.is_relative(), "{}", path.display());
    assert!(
        crate::safeagents::is_executable(&path),
        "{}",
        path.display()
    );
    RelativeUv { _dir: dir, path }
}

#[cfg(test)]
mod tests {
    use super::relative_uv;
    use std::path::Component;

    #[test]
    fn a_relative_uv_runs_from_the_working_folder_lives_in_the_temp_folder_and_goes_when_dropped() {
        let here = std::env::current_dir().unwrap();
        let had_target = here.join("target").exists();
        let temp = std::env::temp_dir().canonicalize().unwrap();

        let uv = relative_uv();
        let path = uv.path.clone();
        assert!(path.is_relative(), "{}", path.display());
        assert!(
            crate::safeagents::is_executable(&path),
            "{}",
            path.display()
        );
        assert_eq!(
            path.components().next(),
            Some(Component::ParentDir),
            "{}",
            path.display()
        );
        let real = here.join(&path).canonicalize().unwrap();
        assert!(
            real.starts_with(&temp),
            "{} isn't in {}",
            real.display(),
            temp.display()
        );
        let folder = real.parent().unwrap().to_path_buf();

        drop(uv);
        assert!(!real.exists(), "{}", real.display());
        assert!(!folder.exists(), "{}", folder.display());
        if !had_target {
            assert!(
                !here.join("target").exists(),
                "it left a target folder in {}",
                here.display()
            );
        }
    }
}
