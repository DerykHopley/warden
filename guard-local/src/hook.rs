//! `guard-local hook` (spec #562, story 12; #914): Claude Code runs it with one event on stdin, and it sends that
//! event to Warden on the Device token. Only an org session's events leave the laptop: Claude Code's login org must be
//! one of the Laptop profile's allowed orgs, on a Company device as on a Personal one.
//!
//! It never gets in the agent's way. Claude Code adds a SessionStart or UserPromptSubmit hook's stdout to the session,
//! and exit 2 blocks a prompt or a tool call (https://code.claude.com/docs/en/hooks), so it writes nothing to stdout
//! and exits 0 whatever happens, within `HOOK_WAIT`, with at most one line on stderr: never the token or the event.

use std::ffi::OsString;
use std::io::{self, Read, Write};
use std::sync::Arc;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::config;
use crate::device_api::DeviceProfileBody;
use crate::device_client::{DeviceApi, Reply, RequestError};
use crate::device_file::LinkedDevice;
use crate::origin::Origin;
use crate::paths::Paths;
use crate::report;
use crate::reporter::PROFILE_PATH;
use crate::token_store::TokenStore;

pub const EVENTS_PATH: &str = "/api/v1/device/events";

/// The longest a run takes, the keyring and Warden together: under the 5 seconds Claude Code's settings give it.
pub const HOOK_WAIT: Duration = Duration::from_secs(4);

/// The largest event sent: Warden refuses a bigger one.
pub const MAX_EVENT_BYTES: usize = 1024 * 1024;

/// How long the allowed orgs read from Warden are used before they're read again.
pub const ALLOWED_ORGS_FRESH_FOR: Duration = Duration::from_secs(5 * 60);

/// What a run sends with.
pub struct Setup {
    pub paths: Paths,
    pub api: Arc<dyn DeviceApi + Send + Sync>,
    pub tokens: Arc<dyn TokenStore + Send + Sync>,
    /// `CLAUDE_CODE_ORGANIZATION_UUID` as Claude Code passed it to the hook.
    pub org_var: Option<OsString>,
    /// The wall clock, as time since the Unix epoch: the allowed orgs' file is judged fresh by it across runs.
    pub now: Duration,
}

/// Sends the event on `stdin`, or doesn't, within `wait`. It never fails: a fault that kept the event back goes to
/// `stderr` as one line. A laptop not set up, not linked or not signed in to an allowed org says nothing.
///
/// The work runs on a thread of its own, left behind when `wait` runs out: a locked keyring waits for a person, and
/// Claude Code waits for the hook.
pub fn run(setup: Setup, stdin: Box<dyn Read + Send>, wait: Duration, stderr: &mut dyn Write) {
    let (tell, told) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tell.send(send_event(&setup, stdin));
    });
    let why = match told.recv_timeout(wait) {
        Ok(why) => why,
        Err(RecvTimeoutError::Timeout) => Some(format!(
            "neither the keyring nor Warden answered within {} seconds",
            wait.as_secs_f64()
        )),
        Err(RecvTimeoutError::Disconnected) => Some("it stopped before it had sent".to_owned()),
    };
    if let Some(why) = why {
        let _ = writeln!(stderr, "guard-local hook: {why}, so the event wasn't sent");
    }
}

/// Sends the event, or says why it didn't (`None` when there's nothing worth saying).
fn send_event(setup: &Setup, stdin: Box<dyn Read + Send>) -> Option<String> {
    let mut event = Vec::new();
    if let Err(error) = stdin
        .take(MAX_EVENT_BYTES as u64 + 1)
        .read_to_end(&mut event)
    {
        return Some(format!(
            "couldn't read the event on stdin ({})",
            error.kind()
        ));
    }
    if event.len() > MAX_EVENT_BYTES {
        return Some("the event is over 1 MiB".to_owned());
    }
    let warden = match config::load(&setup.paths) {
        Ok(Some(config)) => config.warden_url,
        Ok(None) => return None,
        Err(error) => return Some(error.to_string()),
    };
    match LinkedDevice::load(&setup.paths) {
        Ok(Some(_)) => {}
        Ok(None) => return None,
        Err(why) => return Some(why),
    }
    // Only an org session leaves the laptop; signed out, there's nothing to send.
    let org = report::login_org(&setup.paths, setup.org_var.as_ref(), &mut Vec::new())?;
    let kept = AllowedOrgs::load(&setup.paths).filter(|kept| kept.fresh_at(setup.now));
    if kept.as_ref().is_some_and(|kept| !kept.allow(&org)) {
        return None;
    }
    let token = match setup.tokens.load(&warden) {
        Ok(Some(token)) => token,
        Ok(None) => return None,
        Err(why) => return Some(format!("the keyring didn't answer: {why}")),
    };
    let allowed = match kept {
        Some(kept) => kept,
        None => match read_allowed_orgs(setup, &warden, &token) {
            Ok(allowed) => allowed,
            Err(why) => return Some(why),
        },
    };
    if !allowed.allow(&org) {
        return None;
    }
    let sent = setup
        .api
        .post_with_token(&warden, EVENTS_PATH, &token, Some(&event));
    match sent {
        Ok(reply) if (200..300).contains(&reply.status) => None,
        answer => Some(failed(setup, "POST", EVENTS_PATH, answer)),
    }
}

/// The profile's allowed orgs from Warden, kept in the file for the next runs; `Err` says why there are none.
fn read_allowed_orgs(setup: &Setup, warden: &Origin, token: &str) -> Result<AllowedOrgs, String> {
    let reply = match setup.api.get(warden, PROFILE_PATH, token) {
        Ok(reply) if reply.status == 200 => reply,
        answer => return Err(failed(setup, "GET", PROFILE_PATH, answer)),
    };
    let profile: DeviceProfileBody = serde_json::from_slice(&reply.body).map_err(|_| {
        format!("GET {PROFILE_PATH} answered 200 OK with a body Guard Local doesn't read")
    })?;
    let allowed = AllowedOrgs {
        read_at: setup.now.as_secs(),
        allowed_orgs: profile.allowed_orgs.into_iter().map(String::from).collect(),
    };
    // Unsaved, the next run reads them again: one request more, nothing lost.
    let _ = allowed.save(&setup.paths);
    Ok(allowed)
}

/// What a request that wasn't accepted says. A 401 or 403 deletes the allowed orgs' file, so no run sends on them
/// until Warden answers again. Neither the token nor what Warden answered beyond its status goes in it.
fn failed(setup: &Setup, method: &str, path: &str, answer: Result<Reply, RequestError>) -> String {
    match answer {
        Err(why) => why.to_string(),
        Ok(reply) => {
            if matches!(reply.status, 401 | 403) {
                let _ = std::fs::remove_file(setup.paths.allowed_orgs_file());
            }
            format!("{method} {path} answered {}", reply.status_line())
        }
    }
}

/// The allowed orgs' file: the profile's orgs, and when they were read (seconds since the Unix epoch).
#[derive(Debug, Serialize, Deserialize)]
struct AllowedOrgs {
    read_at: u64,
    allowed_orgs: Vec<String>,
}

impl AllowedOrgs {
    /// The file, or `None` when it's missing or not one Guard Local wrote.
    fn load(paths: &Paths) -> Option<AllowedOrgs> {
        let text = std::fs::read(paths.allowed_orgs_file()).ok()?;
        serde_json::from_slice(&text).ok()
    }

    /// Read under `ALLOWED_ORGS_FRESH_FOR` before `now`; one read in the future (a clock set back) isn't.
    fn fresh_at(&self, now: Duration) -> bool {
        now.as_secs()
            .checked_sub(self.read_at)
            .is_some_and(|age| age < ALLOWED_ORGS_FRESH_FOR.as_secs())
    }

    fn allow(&self, org: &str) -> bool {
        self.allowed_orgs
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(org))
    }

    /// Writes the file whole (a new file, mode 0600, moved into place). The new file's name holds this process's
    /// id, as hooks run side by side.
    fn save(&self, paths: &Paths) -> io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::create_dir_all(paths.state_dir())?;
        let file = paths.allowed_orgs_file();
        let new = file.with_extension(format!("json.{}.new", std::process::id()));
        let _ = std::fs::remove_file(&new);
        let text = serde_json::to_vec(self).map_err(io::Error::other)?;
        let mut writer = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&new)?;
        writer.write_all(&text)?;
        drop(writer);
        std::fs::rename(&new, &file)
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::net::TcpListener;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Instant;

    use super::*;
    use crate::config::{self, Config};
    use crate::device_api::DeviceKind;
    use crate::device_client::DeviceClient;
    use crate::device_file::LinkedDevice;
    use crate::origin::{Origin, parse_origin};
    use crate::test_support::laptop::{ORG_A, ORG_B, TempLaptop};
    use crate::test_support::warden_stub::{Step, Stub, answer, retry_after};
    use crate::token_store::fake::FakeKeyring;

    const TOKEN: &str = "wdt_secret_device_token";
    /// An event as Claude Code writes it, with spacing a re-encode would lose.
    const EVENT: &[u8] = b"{\"session_id\":\"s-1\",  \"hook_event_name\":\"PreToolUse\",\n \"tool_input\":{\"command\":\"echo secret-event-text\"}}\n";
    /// The wall clock at the first run, in seconds since the epoch.
    const T0: u64 = 1_800_000_000;
    const FRESH: u64 = ALLOWED_ORGS_FRESH_FOR.as_secs();

    const PROFILE: &str = "GET /api/v1/device/profile";
    const EVENTS: &str = "POST /api/v1/device/events";

    fn profile_allowing_a() -> Step {
        answer(200, format!(r#"{{"allowed_orgs":["{ORG_A}"]}}"#))
    }

    fn accepted() -> Step {
        answer(202, String::new())
    }

    fn refusal(status: u16) -> Step {
        answer(status, r#"{"error":"refused","code":"refused"}"#.to_owned())
    }

    /// A laptop with Guard Local set up for `warden` and linked as `kind`, Claude Code signed in to `org` (signed out
    /// with `None`).
    fn laptop(warden: &Origin, kind: DeviceKind, org: Option<&str>) -> TempLaptop {
        let laptop = match org {
            Some(org) => TempLaptop::signed_in_to(org),
            None => {
                let laptop = TempLaptop::new();
                laptop.claude_json(r#"{"numStartups":3}"#);
                laptop
            }
        };
        config::save(
            &laptop.paths,
            &Config {
                warden_url: warden.clone(),
            },
        )
        .unwrap();
        LinkedDevice {
            device_id: "dev_1".to_owned(),
            kind,
            team: "team_1".to_owned(),
        }
        .save(&laptop.paths)
        .unwrap();
        laptop
    }

    fn keyring_for(warden: &Origin) -> Arc<FakeKeyring> {
        let keyring = FakeKeyring::new();
        keyring.save(warden, TOKEN).unwrap();
        Arc::new(keyring)
    }

    struct Hook<'a> {
        laptop: &'a TempLaptop,
        api: Arc<dyn DeviceApi + Send + Sync>,
        tokens: Arc<dyn TokenStore + Send + Sync>,
        org_var: Option<&'a str>,
        now: u64,
        event: Vec<u8>,
        wait: Duration,
    }

    impl<'a> Hook<'a> {
        fn new(laptop: &'a TempLaptop, warden: &Origin) -> Hook<'a> {
            Hook {
                laptop,
                api: Arc::new(DeviceClient::waiting_at_most(HOOK_WAIT)),
                tokens: keyring_for(warden),
                org_var: None,
                now: T0,
                event: EVENT.to_vec(),
                wait: HOOK_WAIT,
            }
        }

        /// Runs the hook, and gives back what it wrote to stderr, checked to be one line at most and to hold
        /// neither the token nor the event.
        fn run(self) -> String {
            let mut stderr = Vec::new();
            run(
                Setup {
                    paths: self.laptop.paths.clone(),
                    api: self.api,
                    tokens: self.tokens,
                    org_var: self.org_var.map(OsString::from),
                    now: Duration::from_secs(self.now),
                },
                Box::new(Cursor::new(self.event)),
                self.wait,
                &mut stderr,
            );
            let stderr = String::from_utf8(stderr).unwrap();
            assert!(stderr.lines().count() <= 1, "{stderr}");
            assert!(!stderr.contains("wdt_secret"), "{stderr}");
            assert!(!stderr.contains("secret-event-text"), "{stderr}");
            stderr
        }
    }

    fn lines(stub: &Stub) -> Vec<String> {
        stub.asked().into_iter().map(|asked| asked.line).collect()
    }

    /// The allowed orgs' file, as a run read it at `read_at` with only `ORG_A` in it.
    fn keep_allowed_a(laptop: &TempLaptop, read_at: u64) {
        std::fs::write(
            laptop.paths.allowed_orgs_file(),
            format!(r#"{{"read_at":{read_at},"allowed_orgs":["{ORG_A}"]}}"#),
        )
        .unwrap();
    }

    #[test]
    fn a_linked_laptop_with_its_org_allowed_posts_stdin_unchanged_on_the_device_token() {
        let stub = Stub::start(vec![profile_allowing_a(), accepted()]);
        let laptop = laptop(&stub.url, DeviceKind::Personal, Some(ORG_A));
        let stderr = Hook::new(&laptop, &stub.url).run();
        assert_eq!(stderr, "");
        let asked = stub.asked();
        assert_eq!(lines(&stub), [PROFILE, EVENTS]);
        for request in &asked {
            assert_eq!(
                request.header("authorization"),
                Some("Bearer wdt_secret_device_token")
            );
        }
        assert_eq!(asked[1].body, EVENT);
    }

    #[test]
    fn an_org_outside_the_allowed_orgs_sends_no_event_on_a_company_or_a_personal_device() {
        // (the variable, `.claude.json`'s org, whether the event goes): the variable wins over the file.
        let cases = [
            (None, ORG_B, false),
            (Some(ORG_B), ORG_A, false),
            (Some(ORG_A), ORG_B, true),
            (None, ORG_A, true),
        ];
        for kind in [DeviceKind::Company, DeviceKind::Personal] {
            for (org_var, file_org, sent) in cases {
                let stub = Stub::start(vec![profile_allowing_a(), accepted()]);
                let laptop = laptop(&stub.url, kind, Some(file_org));
                let mut hook = Hook::new(&laptop, &stub.url);
                hook.org_var = org_var;
                hook.run();
                let expected: &[&str] = if sent { &[PROFILE, EVENTS] } else { &[PROFILE] };
                assert_eq!(lines(&stub), expected, "{kind:?} {org_var:?} {file_org}");
            }
        }
    }

    #[test]
    fn signed_out_sends_nothing_on_a_company_or_a_personal_device() {
        for kind in [DeviceKind::Company, DeviceKind::Personal] {
            for org_var in [None, Some(""), Some("not-a-uuid")] {
                let stub = Stub::start(vec![profile_allowing_a(), accepted()]);
                let laptop = laptop(&stub.url, kind, None);
                let mut hook = Hook::new(&laptop, &stub.url);
                hook.org_var = org_var;
                assert_eq!(hook.run(), "");
                assert!(stub.asked().is_empty(), "{kind:?}: {:?}", lines(&stub));
            }
        }
    }

    #[test]
    fn the_allowed_orgs_are_read_at_most_once_in_5_minutes_across_runs_and_kept_0600() {
        let stub = Stub::start(vec![
            profile_allowing_a(),
            accepted(),
            accepted(),
            profile_allowing_a(),
            accepted(),
        ]);
        let laptop = laptop(&stub.url, DeviceKind::Personal, Some(ORG_A));
        for now in [T0, T0 + FRESH - 1, T0 + FRESH] {
            let mut hook = Hook::new(&laptop, &stub.url);
            hook.now = now;
            assert_eq!(hook.run(), "", "at {now}");
        }
        assert_eq!(lines(&stub), [PROFILE, EVENTS, EVENTS, PROFILE, EVENTS]);
        let mode = std::fs::metadata(laptop.paths.allowed_orgs_file())
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn a_fresh_file_without_the_org_sends_nothing_and_asks_nothing() {
        let stub = Stub::start(vec![profile_allowing_a(), accepted()]);
        let laptop = laptop(&stub.url, DeviceKind::Company, Some(ORG_A));
        Hook::new(&laptop, &stub.url).run();
        let mut hook = Hook::new(&laptop, &stub.url);
        hook.org_var = Some(ORG_B);
        hook.now = T0 + 1;
        assert_eq!(hook.run(), "");
        assert_eq!(lines(&stub), [PROFILE, EVENTS]);
    }

    #[test]
    fn with_no_fresh_file_and_warden_down_nothing_is_sent() {
        // A stale file, and Warden failing the read: the stale orgs aren't used.
        let stub = Stub::start(vec![answer(503, String::new()), accepted()]);
        let laptop = laptop(&stub.url, DeviceKind::Personal, Some(ORG_A));
        keep_allowed_a(&laptop, T0);
        let mut hook = Hook::new(&laptop, &stub.url);
        hook.now = T0 + FRESH;
        let stderr = hook.run();
        assert_eq!(lines(&stub), [PROFILE]);
        assert!(stderr.contains("503"), "{stderr}");
        // With no file, and the connection refused.
        let stub = Stub::start(vec![Step::Refuse]);
        let laptop = laptop_at(&stub.url);
        let stderr = Hook::new(&laptop, &stub.url).run();
        assert!(!stderr.is_empty());
        assert!(!laptop.paths.allowed_orgs_file().exists());
    }

    fn laptop_at(warden: &Origin) -> TempLaptop {
        laptop(warden, DeviceKind::Personal, Some(ORG_A))
    }

    #[test]
    fn a_401_or_403_deletes_the_file_and_sends_nothing() {
        for status in [401, 403] {
            // Refused on the profile read, with a stale file.
            let stub = Stub::start(vec![refusal(status), accepted()]);
            let laptop = laptop_at(&stub.url);
            keep_allowed_a(&laptop, T0);
            let mut hook = Hook::new(&laptop, &stub.url);
            hook.now = T0 + FRESH;
            hook.run();
            assert_eq!(lines(&stub), [PROFILE], "{status}");
            assert!(!laptop.paths.allowed_orgs_file().exists(), "{status}");
            // Refused on the event, with a fresh file: the next run reads the orgs again.
            let stub = Stub::start(vec![refusal(status)]);
            let laptop = laptop_at(&stub.url);
            keep_allowed_a(&laptop, T0);
            Hook::new(&laptop, &stub.url).run();
            assert_eq!(lines(&stub), [EVENTS], "{status}");
            assert!(!laptop.paths.allowed_orgs_file().exists(), "{status}");
        }
    }

    #[test]
    fn a_body_over_1_mib_is_not_sent_and_one_of_1_mib_is() {
        let stub = Stub::start(vec![profile_allowing_a(), accepted()]);
        let laptop = laptop_at(&stub.url);
        let mut hook = Hook::new(&laptop, &stub.url);
        hook.event = vec![b' '; MAX_EVENT_BYTES + 1];
        let stderr = hook.run();
        assert!(stub.asked().is_empty(), "{:?}", lines(&stub));
        assert!(stderr.contains("1 MiB"), "{stderr}");
        let mut hook = Hook::new(&laptop, &stub.url);
        hook.event = vec![b' '; MAX_EVENT_BYTES];
        hook.run();
        assert_eq!(lines(&stub), [PROFILE, EVENTS]);
        assert_eq!(stub.asked()[1].body.len(), MAX_EVENT_BYTES);
    }

    #[test]
    fn not_linked_no_config_or_no_token_sends_nothing_and_says_nothing() {
        let stub = Stub::start(vec![profile_allowing_a(), accepted()]);
        // No device.json.
        let laptop = laptop_at(&stub.url);
        std::fs::remove_file(laptop.paths.device_file()).unwrap();
        assert_eq!(Hook::new(&laptop, &stub.url).run(), "");
        // No config.
        let laptop = laptop_at(&stub.url);
        std::fs::remove_file(laptop.paths.config_file()).unwrap();
        assert_eq!(Hook::new(&laptop, &stub.url).run(), "");
        // No token in the keyring.
        let laptop = laptop_at(&stub.url);
        let mut hook = Hook::new(&laptop, &stub.url);
        hook.tokens = Arc::new(FakeKeyring::new());
        assert_eq!(hook.run(), "");
        assert!(stub.asked().is_empty(), "{:?}", lines(&stub));
    }

    #[test]
    fn a_keyring_that_does_not_answer_sends_nothing_with_one_line() {
        let stub = Stub::start(vec![profile_allowing_a(), accepted()]);
        let laptop = laptop_at(&stub.url);
        let mut hook = Hook::new(&laptop, &stub.url);
        hook.tokens = Arc::new(FakeKeyring::not_answering("no Secret Service"));
        let stderr = hook.run();
        assert!(stderr.contains("no Secret Service"), "{stderr}");
        assert!(stub.asked().is_empty(), "{:?}", lines(&stub));
    }

    #[test]
    fn each_refusal_of_the_event_ends_the_run_quietly_with_one_line() {
        let refused = || {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            drop(listener);
            parse_origin(&url).unwrap()
        };
        let warden = refused();
        let laptop = laptop_at(&warden);
        keep_allowed_a(&laptop, T0);
        let stderr = Hook::new(&laptop, &warden).run();
        assert!(stderr.contains("no answer"), "{stderr}");
        for step in [
            refusal(401),
            refusal(403),
            retry_after(429, 60, String::new()),
            refusal(500),
        ] {
            let stub = Stub::start(vec![step]);
            let laptop = laptop_at(&stub.url);
            keep_allowed_a(&laptop, T0);
            let stderr = Hook::new(&laptop, &stub.url).run();
            assert_eq!(lines(&stub), [EVENTS]);
            assert!(stderr.starts_with("guard-local hook: "), "{stderr}");
        }
    }

    #[test]
    fn a_warden_that_never_answers_ends_the_run_within_4_seconds() {
        assert!(HOOK_WAIT <= Duration::from_secs(4));
        // Bound, so the connection is taken, but never accepted, so no answer comes.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let warden = parse_origin(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let laptop = laptop_at(&warden);
        let started = Instant::now();
        let stderr = Hook::new(&laptop, &warden).run();
        let took = started.elapsed();
        assert!(took < HOOK_WAIT + Duration::from_millis(500), "{took:?}");
        assert!(!stderr.is_empty());
        drop(listener);
    }
}
