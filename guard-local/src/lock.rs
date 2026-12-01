//! The lock `service install` and `service uninstall` hold while they run (#684), so two runs can't both change the
//! service and both say they set it up. A second run refuses rather than waits: one that waited would replace the
//! first's URL after the first had already said it was running for it.
//!
//! It's an exclusive `flock` on the lock file in the state folder. The holder removes the file when it's done, so
//! a run that opened the file before then may lock a file that's no longer there; `take` sees that and opens the
//! new one.

use std::fs::{File, OpenOptions, TryLockError};
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use crate::paths::Paths;

/// What a second run says, while another holds the lock.
pub const ANOTHER_RUN: &str = "another Guard Local install or uninstall is running: wait for it to finish, then run \
                               this again.";

/// Held until dropped. Dropping it removes the lock file, and, unless `keep_folders` was called, the folders taking
/// it made, so a run that ends with nothing installed leaves the root as it found it.
#[derive(Debug)]
pub struct InstallLock {
    file: File,
    path: PathBuf,
    /// The folders `take` made, outermost first.
    made: Vec<PathBuf>,
    keep_folders: bool,
}

impl InstallLock {
    /// Makes the state folder if it's missing, then locks the lock file in it, or refuses with `ANOTHER_RUN`.
    pub fn take(paths: &Paths) -> Result<InstallLock, String> {
        let path = paths.lock_file();
        let mut made = Vec::new();
        // A holder that ends removes the file, and an uninstall its folder: each retry opens what's there now.
        for _ in 0..10 {
            let dir = paths.state_dir();
            let missing = dir.ancestors().take_while(|path| !path.exists());
            let missing: Vec<PathBuf> = missing.map(Path::to_path_buf).collect();
            std::fs::create_dir_all(&dir)
                .map_err(|error| failed("make", &dir, &error.to_string()))?;
            made.extend(missing.into_iter().rev());

            let file = match OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&path)
            {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(failed("open", &path, &error.to_string())),
            };
            match file.try_lock() {
                Ok(()) => {}
                Err(TryLockError::WouldBlock) => return Err(ANOTHER_RUN.to_owned()),
                Err(TryLockError::Error(error)) => {
                    return Err(failed("lock", &path, &error.to_string()));
                }
            }
            if is_at(&file, &path) {
                return Ok(InstallLock {
                    file,
                    path,
                    made,
                    keep_folders: false,
                });
            }
        }
        Err(failed(
            "lock",
            &path,
            "it kept being removed and made again",
        ))
    }

    /// Whether taking the lock made `dir`: then it wasn't there before this run.
    pub fn made(&self, dir: &Path) -> bool {
        self.made.iter().any(|made| made == dir)
    }

    /// Keeps the folders taking the lock made, when the run leaves an install that uses them.
    pub fn keep_folders(&mut self) {
        self.keep_folders = true;
    }
}

impl Drop for InstallLock {
    fn drop(&mut self) {
        // Only while it's still this lock's file: an uninstall removes the state folder, and a run after it may
        // have made a new one. Best effort: the lock goes with the file handle either way.
        if is_at(&self.file, &self.path) {
            let _ = std::fs::remove_file(&self.path);
        }
        if !self.keep_folders {
            for dir in self.made.iter().rev() {
                let _ = std::fs::remove_dir(dir);
            }
        }
    }
}

/// Whether `path` names the file `file` has open.
fn is_at(file: &File, path: &Path) -> bool {
    match (file.metadata(), std::fs::metadata(path)) {
        (Ok(open), Ok(named)) => open.dev() == named.dev() && open.ino() == named.ino(),
        _ => false,
    }
}

fn failed(what: &str, path: &Path, error: &str) -> String {
    format!("couldn't {what} {}: {error}", path.display())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sandbox() -> (tempfile::TempDir, Paths) {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path().to_path_buf()).unwrap();
        (dir, paths)
    }

    fn is_empty(dir: &Path) -> bool {
        std::fs::read_dir(dir).unwrap().next().is_none()
    }

    #[test]
    fn a_second_take_while_one_is_held_is_refused() {
        let (_dir, paths) = sandbox();
        let held = InstallLock::take(&paths).unwrap();
        assert_eq!(InstallLock::take(&paths).unwrap_err(), ANOTHER_RUN);
        drop(held);
        InstallLock::take(&paths).unwrap();
    }

    #[test]
    fn dropping_it_removes_the_lock_file_and_the_folders_it_made() {
        let (dir, paths) = sandbox();
        let lock = InstallLock::take(&paths).unwrap();
        assert!(lock.made(&paths.state_dir()));
        assert!(paths.lock_file().exists());
        drop(lock);
        assert!(is_empty(dir.path()));
    }

    #[test]
    fn keep_folders_keeps_the_state_folder_but_not_the_lock_file() {
        let (_dir, paths) = sandbox();
        let mut lock = InstallLock::take(&paths).unwrap();
        lock.keep_folders();
        drop(lock);
        assert!(paths.state_dir().is_dir());
        assert!(is_empty(&paths.state_dir()));
    }

    #[test]
    fn a_state_folder_that_was_there_is_not_made_and_stays() {
        let (_dir, paths) = sandbox();
        std::fs::create_dir_all(paths.state_dir()).unwrap();
        let lock = InstallLock::take(&paths).unwrap();
        assert!(!lock.made(&paths.state_dir()));
        drop(lock);
        assert!(paths.state_dir().is_dir());
    }

    #[test]
    fn a_lock_whose_folder_was_removed_does_not_remove_the_next_runs_lock() {
        // An uninstall removes the state folder, lock file and all, while it holds the lock.
        let (_dir, paths) = sandbox();
        let first = InstallLock::take(&paths).unwrap();
        std::fs::remove_dir_all(paths.state_dir()).unwrap();
        let second = InstallLock::take(&paths).unwrap();
        drop(first);
        assert!(paths.lock_file().exists(), "the first removed the second's");
        assert_eq!(InstallLock::take(&paths).unwrap_err(), ANOTHER_RUN);
        drop(second);
    }

    #[test]
    fn a_file_locked_after_its_holder_removed_it_is_not_the_lock() {
        // A run that opened the lock file just before the holder removed it, then locked it once the holder ended.
        let (_dir, paths) = sandbox();
        let held = InstallLock::take(&paths).unwrap();
        let opened_early = File::open(paths.lock_file()).unwrap();
        drop(held);
        opened_early.try_lock().unwrap();
        assert!(!is_at(&opened_early, &paths.lock_file()));
        let next = InstallLock::take(&paths).unwrap();
        assert!(is_at(&next.file, &paths.lock_file()));
    }
}
