//! Fixtures shared by more than one module's unit tests.

pub mod laptop;
pub mod relative_uv;
pub mod warden_stub;

use std::any::Any;
use std::io;
use std::net::{Ipv4Addr, SocketAddr};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use crate::origin::{Origin, parse_origin};

/// The wait a hook run or `status` gets in the tests that check what reached Warden, not the wait itself: no CPU load
/// reaches it, so the run always ends before the test asserts, and leaves no thread behind to take a later run's step
/// (#995). The client keeps `DeviceClient::new()`'s 30 seconds. The waits have tests of their own.
pub const TEST_WAIT: Duration = Duration::from_secs(60);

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

/// An address on 127.0.0.1 that refuses every connection, held until this is dropped: see `refusing_address`.
pub struct HeldAddress {
    pub address: SocketAddr,
    _socket: OwnedFd,
}

/// An address that refuses every connection while the returned guard lives, and that no other socket can bind
/// meanwhile: a socket bound to it, but not listening. A port bound and then freed would refuse too, until another
/// test's stub bound it and took the connection meant to be refused (#995).
///
/// Bound without `SO_REUSEADDR`, which Linux would otherwise let a second socket share while this one doesn't listen.
/// Panics, naming the call that failed and its OS error, rather than give an address that may be free.
pub fn refusing_address() -> HeldAddress {
    fn check(call: &str, result: libc::c_int) {
        if result < 0 {
            panic!(
                "refusing_address: {call} failed: {}",
                io::Error::last_os_error()
            );
        }
    }
    // SAFETY: socket() takes no pointers; a negative result is checked before the descriptor is owned.
    let fd = unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0) };
    check("socket()", fd);
    // SAFETY: `fd` is a socket just opened and owned by nothing else.
    let socket = unsafe { OwnedFd::from_raw_fd(fd) };
    // Not inherited by a child another test starts, which would hold the port after the guard is dropped.
    // SAFETY: fcntl on a descriptor this function owns, with no pointers.
    check("fcntl(FD_CLOEXEC)", unsafe {
        libc::fcntl(socket.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC)
    });
    // SAFETY: sockaddr_in is plain data, valid all zeros.
    let mut address: libc::sockaddr_in = unsafe { std::mem::zeroed() };
    #[cfg(target_os = "macos")]
    {
        address.sin_len = std::mem::size_of::<libc::sockaddr_in>() as u8;
    }
    address.sin_family = libc::AF_INET as libc::sa_family_t;
    address.sin_addr.s_addr = u32::from(Ipv4Addr::LOCALHOST).to_be();
    address.sin_port = 0; // a spare port, picked by the OS
    let mut length = std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t;
    // SAFETY: `address` is a sockaddr_in of `length` bytes, alive across the call.
    check("bind(127.0.0.1:0)", unsafe {
        libc::bind(
            socket.as_raw_fd(),
            (&raw const address).cast::<libc::sockaddr>(),
            length,
        )
    });
    // SAFETY: `address` and `length` are writable and sized for a sockaddr_in.
    check("getsockname()", unsafe {
        libc::getsockname(
            socket.as_raw_fd(),
            (&raw mut address).cast::<libc::sockaddr>(),
            &mut length,
        )
    });
    HeldAddress {
        address: SocketAddr::from((Ipv4Addr::LOCALHOST, u16::from_be(address.sin_port))),
        _socket: socket,
    }
}

/// A `refusing_address` as a Warden URL, for a test whose first request should meet a refused connection. Keep the
/// guard bound to a name (not `_`) for the whole test: dropping it frees the port.
pub fn refusing_origin() -> (HeldAddress, Origin) {
    let held = refusing_address();
    let warden = parse_origin(&format!("http://{}", held.address)).unwrap();
    (held, warden)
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
    fn a_refusing_address_refuses_connections_and_cannot_be_bound_while_held() {
        let held = refusing_address();
        assert!(held.address.ip().is_loopback(), "{}", held.address);
        for _ in 0..3 {
            let connected = std::net::TcpStream::connect(held.address);
            assert_eq!(
                connected.as_ref().map_err(|error| error.kind()).err(),
                Some(std::io::ErrorKind::ConnectionRefused),
                "{connected:?}"
            );
        }
        let bound = std::net::TcpListener::bind(held.address);
        assert!(bound.is_err(), "bound {}: {bound:?}", held.address);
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
