//! Fixtures shared by more than one module's unit tests.

pub mod laptop;
pub mod relative_uv;
pub mod warden_stub;

use std::any::Any;
use std::path::Path;
use std::process::Command;

/// Writes `text` to `file`, making its folder first, and makes it executable, so a test can run it at once.
///
/// A child `sh` writes it, and this waits for that child to exit, so the test process never holds a write handle on
/// the file. A child another test thread started while it held one would keep that handle until the child execs, and
/// Linux would then refuse to run the file: "Text file busy" (#979). Panics, naming the file, when it can't be written.
pub fn executable(file: &Path, text: &str) {
    let folder = file.parent().unwrap();
    let wrote = Command::new("/bin/sh")
        .args([
            "-c",
            r#"mkdir -p -- "$1" && printf %s "$3" > "$2" && chmod 755 -- "$2""#,
        ])
        .arg("sh")
        .args([folder.as_os_str(), file.as_os_str()])
        .arg(text)
        .output()
        .unwrap_or_else(|error| {
            panic!(
                "couldn't write {}: /bin/sh didn't start: {error}",
                file.display()
            )
        });
    assert!(
        wrote.status.success(),
        "couldn't write {}: /bin/sh {}: {}",
        file.display(),
        wrote.status,
        String::from_utf8_lossy(&wrote.stderr).trim()
    );
}

/// The text a panic was raised with, as `catch_unwind` hands it back.
pub fn panic_message(payload: &(dyn Any + Send)) -> String {
    if let Some(text) = payload.downcast_ref::<String>() {
        text.clone()
    } else if let Some(text) = payload.downcast_ref::<&str>() {
        (*text).to_owned()
    } else {
        "a panic with no text".to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// Tells the threads spawning children to stop, also when the test panics first, so the scope can end.
    struct StopOnDrop<'a>(&'a AtomicBool);

    impl Drop for StopOnDrop<'_> {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Relaxed);
        }
    }

    /// A child another thread starts while the test process holds a script's write handle inherits that handle until
    /// the child execs, and Linux then refuses to run the script ("Text file busy", #979). A script `executable` wrote
    /// runs at once, every time, however many children other threads start meanwhile.
    #[test]
    fn a_script_it_writes_runs_at_once_while_other_threads_start_children() {
        const ROUNDS: usize = 200;
        let dir = tempfile::tempdir().unwrap();
        let stop = AtomicBool::new(false);
        let failures = std::thread::scope(|scope| {
            let _stop = StopOnDrop(&stop);
            for _ in 0..4 {
                scope.spawn(|| {
                    while !stop.load(Ordering::Relaxed) {
                        Command::new("true").status().unwrap();
                    }
                });
            }
            let mut failures = Vec::new();
            for round in 0..ROUNDS {
                let script = dir.path().join(format!("round-{round}"));
                executable(&script, "#!/bin/sh\nexit 0\n");
                match Command::new(&script).status() {
                    Ok(status) if status.success() => {}
                    ran => failures.push(format!("round {round}: {ran:?}")),
                }
            }
            failures
        });
        assert!(
            failures.is_empty(),
            "{} of {ROUNDS} scripts didn't run: {failures:?}",
            failures.len()
        );
    }

    #[test]
    fn a_script_it_cannot_write_panics_naming_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let not_a_folder = dir.path().join("file");
        std::fs::write(&not_a_folder, "").unwrap();
        let script = not_a_folder.join("script");
        let Err(panic) = std::panic::catch_unwind(|| executable(&script, "#!/bin/sh\n")) else {
            panic!("expected a panic writing {}", script.display());
        };
        let message = panic_message(&*panic);
        assert!(message.contains(&script.display().to_string()), "{message}");
    }
}
