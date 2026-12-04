//! The lock `service install` and `service uninstall` hold while they run (#684), so two runs can't both change the
//! service and both say they set it up. A second install or uninstall refuses rather than waits: one that waited would
//! replace the first's URL after the first had already said it was running for it. `login` holds it too, while it
//! changes Claude Code's settings, so an uninstall can't take the hook out at the same time (#915), and so does the
//! service while it writes them. Those two are brief writers (`take_waiting`): an install or uninstall waits a moment
//! for one, as a caller may already see what it wrote (#1109).
//!
//! It's an exclusive `flock` on the lock file in the state folder. The holder removes the file when it's done, so
//! a run that opened the file before then may lock a file that's no longer there; `take` sees that and opens the
//! new one.

use std::fmt;
use std::fs::{File, OpenOptions, TryLockError};
use std::io;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::paths::Paths;

/// How often `take_waiting` tries the lock again.
const RETRY: Duration = Duration::from_millis(50);

/// Who may hold the lock, in the words every refusal uses: the lock can't say which run it is (#921).
macro_rules! running {
    () => {
        "another Guard Local install, uninstall or login is running"
    };
}

/// That another run holds the lock, without what to do: `login` adds its own advice.
pub const RUNNING: &str = running!();

/// What a second install or uninstall says, while another run holds the lock.
pub const ANOTHER_RUN: &str = concat!(running!(), ": wait for it to finish, then run this again.");

/// Why `take` didn't take the lock.
#[derive(Debug, PartialEq, Eq)]
pub enum LockError {
    /// Another install, uninstall or login holds it.
    AnotherRun,
    /// It couldn't be taken at all (a folder or file it couldn't make, no `flock`): why, naming the path.
    Failed(String),
}

impl fmt::Display for LockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            LockError::AnotherRun => f.write_str(ANOTHER_RUN),
            LockError::Failed(why) => f.write_str(why),
        }
    }
}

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
    /// Makes the state folder if it's missing, then locks the lock file in it, or refuses with `AnotherRun`. When
    /// it can't, it takes away what it made first, so a run that stops here leaves the root as it found it. For an
    /// install or uninstall: it waits up to `BRIEF_WAIT` while a brief writer (`take_waiting`) holds the lock, whose
    /// writes a caller may already see (#1109), and refuses at once while another install or uninstall does.
    pub fn take(paths: &Paths) -> Result<InstallLock, LockError> {
        take_after_brief(paths, BRIEF_WAIT)
    }

    /// `take_marked`, trying again every `RETRY` for up to `wait` while another run holds the lock. For the writers
    /// that hold it only for a moment, so each can wait out the other's write: `login` writing its hook, and the
    /// service writing Claude Code's base URL and trace variables (#925). It marks the lock as a brief writer's while
    /// it holds it.
    pub fn take_waiting(paths: &Paths, wait: Duration) -> Result<InstallLock, LockError> {
        let deadline = Instant::now() + wait;
        loop {
            match take_marked(paths, true) {
                Err(LockError::AnotherRun) if Instant::now() < deadline => {
                    std::thread::sleep(RETRY.min(deadline - Instant::now()));
                }
                taken => return taken,
            }
        }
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

/// What a brief writer (`take_waiting`) puts in the lock file while it holds it, so an install or uninstall that finds
/// the lock held can tell it may wait.
const BRIEF: &[u8] = b"brief\n";

/// What any other holder (`take`: an install or uninstall) puts in the lock file, so a second one is refused at once.
const LONG: &[u8] = b"long\n";

/// How long an install or uninstall waits for a brief writer to let go: far longer than the service holds the lock to
/// write Claude Code's settings, or a login to write its hook.
pub const BRIEF_WAIT: Duration = Duration::from_secs(2);

/// `take`, waiting up to `wait` while a brief writer holds the lock: the tests wait less.
fn take_after_brief(paths: &Paths, wait: Duration) -> Result<InstallLock, LockError> {
    let deadline = Instant::now() + wait;
    loop {
        match take_marked(paths, false) {
            Err(LockError::AnotherRun) if Instant::now() < deadline && !held_long(paths) => {
                std::thread::sleep(RETRY.min(deadline - Instant::now()));
            }
            taken => return taken,
        }
    }
}

/// Takes the lock without waiting, and marks the lock file as a `brief` writer's or a `LONG` holder's.
fn take_marked(paths: &Paths, brief: bool) -> Result<InstallLock, LockError> {
    let lock = take_with(paths, File::try_lock)?;
    // Best effort: a holder whose mark didn't land only makes an install wait `BRIEF_WAIT` before it's refused. A
    // brief writer killed while holding leaves its mark, until the next holder writes over it here: a delay too.
    let _ = lock.file.set_len(0);
    let _ = lock.file.write_all_at(if brief { BRIEF } else { LONG }, 0);
    hold_for_tests();
    Ok(lock)
}

/// Whether the lock file says an install, uninstall or other long holder holds the lock: only then is an install
/// refused at once. Anything else is tried again while the wait lasts: a file gone (a holder's `Drop` removes it just
/// before it lets go), or not yet marked (a holder between its lock and its mark).
fn held_long(paths: &Paths) -> bool {
    std::fs::read(paths.lock_file()).is_ok_and(|held| held == LONG)
}

/// `take`, locking each file it opens with `try_lock`: the unit tests stand in a lock that fails.
fn take_with(
    paths: &Paths,
    try_lock: impl Fn(&File) -> Result<(), TryLockError>,
) -> Result<InstallLock, LockError> {
    let path = paths.lock_file();
    let mut made = Vec::new();
    match lock_making(paths, &path, &mut made, try_lock) {
        Ok(file) => Ok(InstallLock {
            file,
            path,
            made,
            keep_folders: false,
        }),
        Err(error) => {
            remove_folders(&made);
            Err(error)
        }
    }
}

/// Makes the state folder, noting in `made` each folder it makes, and locks the lock file in it.
fn lock_making(
    paths: &Paths,
    path: &Path,
    made: &mut Vec<PathBuf>,
    try_lock: impl Fn(&File) -> Result<(), TryLockError>,
) -> Result<File, LockError> {
    // A holder that ends removes the file, and an uninstall its folder: each retry opens what's there now.
    for _ in 0..10 {
        let dir = paths.state_dir();
        // Noted before they're made, so a make that fails partway is taken away too. A folder a retry makes again
        // is noted once.
        for folder in dir.ancestors().take_while(|folder| !folder.exists()) {
            if !made.iter().any(|noted| noted == folder) {
                made.push(folder.to_path_buf());
            }
        }
        made.sort_by_key(|folder| folder.components().count());
        std::fs::create_dir_all(&dir).map_err(|error| failed("make", &dir, &error.to_string()))?;

        let Some((file, created)) = open(path)? else {
            continue;
        };
        match try_lock(&file) {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Err(LockError::AnotherRun),
            Err(TryLockError::Error(error)) => {
                if created {
                    let _ = std::fs::remove_file(path);
                }
                return Err(failed("lock", path, &error.to_string()));
            }
        }
        if is_at(&file, path) {
            return Ok(file);
        }
    }
    Err(failed("lock", path, "it kept being removed and made again"))
}

/// Opens the lock file, making it when it's missing, and says whether this call made it. `None` when it, or its
/// folder, went before it could be opened.
fn open(path: &Path) -> Result<Option<(File, bool)>, LockError> {
    for create in [true, false] {
        let opened = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(create)
            .open(path);
        match opened {
            Ok(file) => return Ok(Some((file, create))),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(failed("open", path, &error.to_string())),
        }
    }
    Ok(None)
}

/// Removes each folder in `made` that's empty, innermost first. Best effort: a folder another run has since put
/// something in stays.
fn remove_folders(made: &[PathBuf]) {
    for dir in made.iter().rev() {
        let _ = std::fs::remove_dir(dir);
    }
}

/// The container test of two installs started together (#684) sets `TEST_HOLD_VAR` to hold the lock that many
/// milliseconds, so the second install surely starts while the first holds it. Only in debug builds: a release
/// binary never reads it.
pub const TEST_HOLD_VAR: &str = "GUARD_LOCAL_TEST_HOLD_LOCK_MS";

fn hold_for_tests() {
    #[cfg(debug_assertions)]
    if let Some(millis) = std::env::var(TEST_HOLD_VAR)
        .ok()
        .and_then(|millis| millis.parse().ok())
    {
        std::thread::sleep(std::time::Duration::from_millis(millis));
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
            remove_folders(&self.made);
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

fn failed(what: &str, path: &Path, error: &str) -> LockError {
    LockError::Failed(format!("couldn't {what} {}: {error}", path.display()))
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
        assert_eq!(
            InstallLock::take(&paths).unwrap_err(),
            LockError::AnotherRun
        );
        drop(held);
        InstallLock::take(&paths).unwrap();
    }

    #[test]
    fn an_install_waits_for_a_brief_writer_that_lets_go_within_its_wait() {
        // #1109 verify: the service's applier held the lock across its two writes, so an uninstall run once the base
        // URL showed was refused.
        let (_dir, paths) = sandbox();
        let brief = InstallLock::take_waiting(&paths, Duration::ZERO).unwrap();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(brief);
        });
        let taken = take_after_brief(&paths, Duration::from_secs(5));
        writer.join().unwrap();
        taken.unwrap();
    }

    #[test]
    fn an_install_waits_for_a_writer_that_has_locked_but_not_yet_marked_the_file() {
        // #1109 review: a writer between its lock and its mark leaves the file empty, which read as a long holder.
        let (_dir, paths) = sandbox();
        let brief = InstallLock::take_waiting(&paths, Duration::ZERO).unwrap();
        brief.file.set_len(0).unwrap();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(brief);
        });
        let taken = take_after_brief(&paths, Duration::from_secs(5));
        writer.join().unwrap();
        taken.unwrap();
    }

    #[test]
    fn only_a_long_holders_mark_refuses_at_once() {
        // (what the lock file holds, whether an install refuses at once): a file gone (its holder's `Drop` just
        // removed it) or not yet marked is tried again while the wait lasts (#1109 review).
        let rows: [(Option<&[u8]>, bool); 4] = [
            (None, false),
            (Some(b""), false),
            (Some(BRIEF), false),
            (Some(LONG), true),
        ];
        for (held, refused) in rows {
            let (_dir, paths) = sandbox();
            std::fs::create_dir_all(paths.state_dir()).unwrap();
            if let Some(held) = held {
                std::fs::write(paths.lock_file(), held).unwrap();
            }
            assert_eq!(held_long(&paths), refused, "{held:?}");
        }
    }

    #[test]
    fn a_brief_writer_holding_past_the_wait_still_refuses_an_install() {
        let (_dir, paths) = sandbox();
        let _brief = InstallLock::take_waiting(&paths, Duration::ZERO).unwrap();
        let started = Instant::now();
        assert_eq!(
            take_after_brief(&paths, Duration::from_millis(200)).unwrap_err(),
            LockError::AnotherRun
        );
        assert!(started.elapsed() >= Duration::from_millis(200));
    }

    #[test]
    fn an_install_holding_it_refuses_another_at_once_even_over_a_killed_writers_file() {
        // A brief writer killed while it held the lock leaves its lock file: the install that takes it next is no
        // brief writer, so a second install is refused at once, as #684 has it.
        let (_dir, paths) = sandbox();
        std::fs::create_dir_all(paths.state_dir()).unwrap();
        std::fs::write(paths.lock_file(), BRIEF).unwrap();
        let _install = InstallLock::take(&paths).unwrap();
        let started = Instant::now();
        assert_eq!(
            take_after_brief(&paths, Duration::from_secs(5)).unwrap_err(),
            LockError::AnotherRun
        );
        assert!(started.elapsed() < Duration::from_secs(1));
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
        assert_eq!(
            InstallLock::take(&paths).unwrap_err(),
            LockError::AnotherRun
        );
        drop(second);
    }

    #[test]
    fn a_lock_that_fails_takes_away_the_file_and_the_folders_it_made() {
        // flock can fail outright, on a file system without locks (#684 review).
        let (dir, paths) = sandbox();
        let failure = take_with(&paths, |_| {
            Err(TryLockError::Error(io::Error::other("no locks here")))
        })
        .unwrap_err();
        assert!(
            matches!(&failure, LockError::Failed(why) if why.contains("no locks here")),
            "{failure:?}"
        );
        assert!(is_empty(dir.path()));
    }

    #[test]
    fn a_lock_that_fails_leaves_a_state_folder_that_was_there() {
        let (_dir, paths) = sandbox();
        std::fs::create_dir_all(paths.state_dir()).unwrap();
        take_with(&paths, |_| {
            Err(TryLockError::Error(io::Error::other("no locks here")))
        })
        .unwrap_err();
        assert!(paths.state_dir().is_dir());
    }

    #[test]
    fn a_lock_file_that_keeps_being_removed_gives_up_and_takes_away_the_folders_it_made() {
        let (dir, paths) = sandbox();
        let lock_file = paths.lock_file();
        let failure = take_with(&paths, |_| {
            std::fs::remove_file(&lock_file).unwrap();
            Ok(())
        })
        .unwrap_err();
        assert!(
            matches!(&failure, LockError::Failed(why) if why.contains("kept being removed")),
            "{failure:?}"
        );
        assert!(is_empty(dir.path()));
    }

    #[test]
    fn folders_made_again_on_a_retry_are_noted_once() {
        // An uninstall removed the state folder between this run's open and its lock: the retry makes it again.
        let (_dir, paths) = sandbox();
        let local = paths.root().join(".local");
        let removed = std::cell::Cell::new(false);
        let lock = take_with(&paths, |file| {
            if !removed.replace(true) {
                std::fs::remove_dir_all(&local).unwrap();
            }
            file.try_lock()
        })
        .unwrap();
        let state = paths.root().join(".local/state");
        assert_eq!(lock.made, [local, state, paths.state_dir()]);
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
