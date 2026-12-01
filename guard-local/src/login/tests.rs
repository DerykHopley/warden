use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::io::{BufReader, Read};
use std::net::{TcpListener, TcpStream};
use std::num::NonZeroU64;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::{Arc, Mutex};

use super::*;
use crate::config::Config;
use crate::origin::parse_origin;
use crate::token_store::fake::FakeKeyring;

const TEAM: &str = "org_test";
const DEVICE_CODE: &str = "dc_secret_device_code";
const USER_CODE: &str = "ABCD-EFGH";
const TOKEN: &str = "wdt_secret_device_token";
const DEVICE_ID: &str = "dev_1";

// The stub Warden's answers, each built from the generated Device API types, so a contract change fails here.

fn started(expires_in: u64, interval: u64) -> String {
    serde_json::to_string(&DeviceCodeStarted {
        device_code: DEVICE_CODE.try_into().unwrap(),
        expires_in: NonZeroU64::new(expires_in).unwrap(),
        interval: NonZeroU64::new(interval).unwrap(),
        user_code: USER_CODE.try_into().unwrap(),
    })
    .unwrap()
}

fn issued(device_id: &str, token: &str) -> String {
    serde_json::to_string(&DeviceTokenIssued {
        device_id: device_id.try_into().unwrap(),
        device_token: token.try_into().unwrap(),
    })
    .unwrap()
}

fn refusal(code: &str, error: &str) -> String {
    serde_json::to_string(&DeviceApiError {
        code: Some(code.to_owned()),
        error: error.try_into().unwrap(),
    })
    .unwrap()
}

enum Step {
    /// Answers the next request with this status, these headers and this body.
    Answer(u16, Vec<(&'static str, String)>, String),
    /// Sends this status and only the first half of this body, then closes: the connection drops mid-answer.
    CutOff(u16, String),
    /// Stops listening, so every request after this one finds the port closed.
    Refuse,
}

fn answer(status: u16, body: String) -> Step {
    Step::Answer(status, Vec::new(), body)
}

fn retry_after(status: u16, seconds: u64, body: String) -> Step {
    Step::Answer(status, vec![("Retry-After", seconds.to_string())], body)
}

fn pending() -> Step {
    answer(202, "{}".to_owned())
}

/// One request the stub was sent: its method and path, and its body as JSON.
#[derive(Debug, Clone)]
struct Asked {
    line: String,
    body: serde_json::Value,
}

/// A Warden on a spare port of 127.0.0.1 that answers with `steps`, in order, and records what it was sent.
struct Stub {
    url: Origin,
    asked: Arc<Mutex<Vec<Asked>>>,
}

impl Stub {
    fn start(steps: Vec<Step>) -> Stub {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = parse_origin(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let asked = Arc::new(Mutex::new(Vec::new()));
        let record = Arc::clone(&asked);
        let mut steps = VecDeque::from(steps);
        std::thread::spawn(move || {
            loop {
                if matches!(steps.front(), Some(Step::Refuse)) {
                    return; // drops the listener
                }
                let Ok((stream, _)) = listener.accept() else {
                    return;
                };
                let step = steps.pop_front();
                serve(stream, step, &record);
            }
        });
        Stub { url, asked }
    }

    fn asked(&self) -> Vec<Asked> {
        self.asked.lock().unwrap().clone()
    }
}

fn serve(stream: TcpStream, step: Option<Step>, asked: &Mutex<Vec<Asked>>) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() {
        return;
    }
    let mut length = 0;
    loop {
        let mut header = String::new();
        match reader.read_line(&mut header) {
            Ok(0) | Err(_) => break,
            Ok(_) if header == "\r\n" => break,
            Ok(_) => {
                if let Some((name, value)) = header.split_once(':')
                    && name.eq_ignore_ascii_case("content-length")
                {
                    length = value.trim().parse().unwrap_or(0);
                }
            }
        }
    }
    let mut body = vec![0; length];
    let _ = reader.read_exact(&mut body);
    asked.lock().unwrap().push(Asked {
        line: line
            .split_whitespace()
            .take(2)
            .collect::<Vec<_>>()
            .join(" "),
        body: serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null),
    });
    let (status, headers, body, sent) = match step {
        Some(Step::Answer(status, headers, body)) => {
            let sent = body.len();
            (status, headers, body, sent)
        }
        Some(Step::CutOff(status, body)) => {
            let sent = body.len() / 2;
            (status, Vec::new(), body, sent)
        }
        _ => {
            let body = "the stub has no answer left".to_owned();
            let sent = body.len();
            (500, Vec::new(), body, sent)
        }
    };
    let mut response = format!(
        "HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (name, value) in headers {
        response.push_str(&format!("{name}: {value}\r\n"));
    }
    response.push_str("\r\n");
    response.push_str(&body[..sent]);
    let mut stream = stream;
    let _ = stream.write_all(response.as_bytes());
}

/// Time that passes only when the login sleeps, recording each wait in seconds.
#[derive(Default)]
struct TestClock {
    now: Cell<Duration>,
    waits: RefCell<Vec<u64>>,
}

impl Clock for TestClock {
    fn now(&self) -> Duration {
        self.now.get()
    }

    fn sleep(&self, wait: Duration) {
        self.waits.borrow_mut().push(wait.as_secs());
        self.now.set(self.now.get() + wait);
    }
}

impl TestClock {
    fn waits(&self) -> Vec<u64> {
        self.waits.borrow().clone()
    }
}

struct Sandbox {
    _dir: tempfile::TempDir,
    paths: Paths,
}

/// A root with nothing in it: not set up.
fn empty_sandbox() -> Sandbox {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::at(dir.path().to_path_buf()).unwrap();
    Sandbox { _dir: dir, paths }
}

/// A root with a config pointing at `warden`.
fn installed(warden: &Origin) -> Sandbox {
    let sandbox = empty_sandbox();
    config::save(
        &sandbox.paths,
        &Config {
            warden_url: warden.clone(),
        },
    )
    .unwrap();
    sandbox
}

/// What one login run said and returned.
struct Ran {
    result: Result<(), Failure>,
    out: String,
    err: String,
}

/// A request with these flags, as your own user, with no terminal.
fn request<'a>(team: Option<&'a str>, kind: Option<&'a str>) -> Request<'a> {
    Request {
        team,
        kind,
        as_root: false,
        terminal: None,
    }
}

fn login_with(
    sandbox: &Sandbox,
    request: Request,
    keyring: &FakeKeyring,
    clock: &TestClock,
) -> Ran {
    let client = DeviceClient::new();
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let result = login(
        &sandbox.paths,
        request,
        &client,
        keyring,
        clock,
        &mut out,
        &mut err,
    );
    Ran {
        result,
        out: String::from_utf8(out).unwrap(),
        err: String::from_utf8(err).unwrap(),
    }
}

fn login_as(sandbox: &Sandbox, keyring: &FakeKeyring, clock: &TestClock) -> Ran {
    login_with(
        sandbox,
        request(Some(TEAM), Some("company")),
        keyring,
        clock,
    )
}

/// Every file under the root, with its contents.
fn files(root: &Path) -> Vec<(String, Vec<u8>)> {
    let mut found = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                stack.push(path);
            } else {
                found.push((path.display().to_string(), std::fs::read(&path).unwrap()));
            }
        }
    }
    found
}

fn contains(haystack: &[u8], needle: &str) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle.as_bytes())
}

/// Nothing stored, no `device.json`.
fn assert_nothing_kept(sandbox: &Sandbox, keyring: &FakeKeyring, stub: &Stub) {
    assert_eq!(keyring.token(stub.url.as_str()), None);
    assert!(!sandbox.paths.device_file().exists());
}

#[test]
fn login_starts_a_code_prints_where_to_approve_it_polls_and_keeps_the_token() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        pending(),
        pending(),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());

    let ran = login_as(&sandbox, &keyring, &clock);

    assert_eq!(ran.result, Ok(()), "{}{}", ran.out, ran.err);
    assert!(
        ran.out.contains(&format!(
            "Open {}/device in your browser, signed in to Warden, and enter the code {USER_CODE}. \
                 It works for 10 minutes.",
            stub.url
        )),
        "{}",
        ran.out
    );
    assert!(
        ran.out
            .contains("Linked: this laptop is a Company device in your Team."),
        "{}",
        ran.out
    );
    let asked = stub.asked();
    assert_eq!(asked.len(), 4);
    assert_eq!(asked[0].line, format!("POST {START_PATH}"));
    assert_eq!(
        asked[0].body,
        serde_json::json!({ "team": TEAM, "kind": "company" })
    );
    for poll in &asked[1..] {
        assert_eq!(poll.line, format!("POST {POLL_PATH}"));
        assert_eq!(poll.body, serde_json::json!({ "device_code": DEVICE_CODE }));
    }
    assert_eq!(clock.waits(), [5, 5, 5]);

    assert_eq!(keyring.token(stub.url.as_str()), Some(TOKEN.to_owned()));
    let file = sandbox.paths.device_file();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&std::fs::read(&file).unwrap()).unwrap(),
        serde_json::json!({ "device_id": DEVICE_ID, "kind": "company", "team": TEAM })
    );
    let mode = std::fs::metadata(&file).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600, "{mode:o}");

    // The token and the device code show nowhere: not on stdout, not on stderr, not in any file.
    for secret in [TOKEN, DEVICE_CODE] {
        assert!(!ran.out.contains(secret), "stdout holds {secret}");
        assert!(!ran.err.contains(secret), "stderr holds {secret}");
        for (path, bytes) in files(sandbox.paths.root()) {
            assert!(!contains(&bytes, secret), "{path} holds {secret}");
        }
    }
}

#[test]
fn a_personal_device_says_so() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_with(
        &sandbox,
        request(Some(TEAM), Some("personal")),
        &keyring,
        &clock,
    );
    assert_eq!(ran.result, Ok(()));
    assert!(ran.out.contains("a Personal device"), "{}", ran.out);
    assert_eq!(stub.asked()[0].body["kind"], "personal");
}

#[test]
fn logging_in_again_replaces_the_token_and_rewrites_device_json() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(201, issued("dev_first", "wdt_first")),
        answer(201, started(600, 5)),
        answer(201, issued("dev_second", "wdt_second")),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());

    assert_eq!(login_as(&sandbox, &keyring, &clock).result, Ok(()));
    assert_eq!(
        keyring.token(stub.url.as_str()),
        Some("wdt_first".to_owned())
    );
    let ran = login_with(&sandbox, request(Some(TEAM), Some("p")), &keyring, &clock);

    assert_eq!(ran.result, Ok(()));
    assert_eq!(
        keyring.token(stub.url.as_str()),
        Some("wdt_second".to_owned())
    );
    assert_eq!(keyring.entries.borrow().len(), 1);
    assert_eq!(
        LinkedDevice::load(&sandbox.paths).unwrap(),
        Some(LinkedDevice {
            device_id: "dev_second".to_owned(),
            kind: DeviceKind::Personal,
            team: TEAM.to_owned(),
        })
    );
}

#[test]
fn slow_down_waits_its_retry_after_then_adds_five_seconds_to_the_interval() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        retry_after(429, 2, refusal("slow_down", "polled too soon")),
        pending(),
        pending(),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    assert_eq!(login_as(&sandbox, &keyring, &clock).result, Ok(()));
    assert_eq!(clock.waits(), [5, 2, 10, 10]);
}

#[test]
fn rate_limited_waits_its_retry_after_and_keeps_the_interval() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        retry_after(429, 7, refusal("rate_limited", "too many")),
        pending(),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    assert_eq!(login_as(&sandbox, &keyring, &clock).result, Ok(()));
    assert_eq!(clock.waits(), [5, 7, 5]);
}

#[test]
fn a_503_is_polled_again_at_the_interval_with_one_line_on_stderr() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(503, "<html>down</html>".to_owned()),
        answer(503, "<html>down</html>".to_owned()),
        pending(),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_as(&sandbox, &keyring, &clock);
    assert_eq!(ran.result, Ok(()));
    assert_eq!(clock.waits(), [5, 5, 5, 5]);
    assert_eq!(ran.err.lines().count(), 1, "{}", ran.err);
    assert!(ran.err.contains("503"), "{}", ran.err);
}

#[test]
fn a_refused_connection_is_polled_again_at_the_interval_with_one_line_on_stderr() {
    let stub = Stub::start(vec![answer(201, started(15, 5)), Step::Refuse]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_as(&sandbox, &keyring, &clock);
    // Refused until the code expires: polled at 5 and 10 seconds, and expired at 15.
    let failure = ran.result.unwrap_err();
    assert!(failure.message.contains("guard-local login"), "{failure}");
    assert_eq!(clock.waits(), [5, 5, 5]);
    assert_eq!(ran.err.lines().count(), 1, "{}", ran.err);
    assert!(ran.err.contains(stub.url.as_str()), "{}", ran.err);
    assert_nothing_kept(&sandbox, &keyring, &stub);
}

#[test]
fn a_code_used_or_expired_on_the_server_stops_saying_to_log_in_again() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        pending(),
        answer(404, refusal("no_such_code", "no such code")),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let failure = login_as(&sandbox, &keyring, &clock).result.unwrap_err();
    assert_eq!(failure.code, 1);
    assert!(failure.message.contains("expired or was used"), "{failure}");
    assert!(failure.message.contains("guard-local login"), "{failure}");
    assert_nothing_kept(&sandbox, &keyring, &stub);
}

#[test]
fn a_code_that_expires_on_the_laptops_clock_stops_saying_to_log_in_again() {
    let stub = Stub::start(vec![answer(201, started(15, 5)), pending(), pending()]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let failure = login_as(&sandbox, &keyring, &clock).result.unwrap_err();
    assert_eq!(failure.code, 1);
    assert!(failure.message.contains("expired"), "{failure}");
    assert!(failure.message.contains("guard-local login"), "{failure}");
    assert_eq!(
        stub.asked().len(),
        3,
        "the start and two polls, none after 15 seconds"
    );
    assert_nothing_kept(&sandbox, &keyring, &stub);
}

/// Runs a login whose start gets `step`, and returns its failure, checking it stored nothing.
fn start_refused(step: Step) -> (Failure, Origin) {
    let stub = Stub::start(vec![step]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_as(&sandbox, &keyring, &clock);
    let failure = ran.result.unwrap_err();
    assert_eq!(failure.code, 1);
    assert_eq!(keyring.calls(), ["check"]);
    assert_nothing_kept(&sandbox, &keyring, &stub);
    assert!(clock.waits().is_empty());
    (failure, stub.url.clone())
}

#[test]
fn an_unknown_team_names_the_team_and_the_flag() {
    let (failure, _) = start_refused(answer(404, refusal("no_such_team", "no such Team")));
    assert!(
        failure
            .message
            .contains("Warden has no Team `org_test`: check `--team`"),
        "{failure}"
    );
}

#[test]
fn a_rate_limited_start_names_the_wait() {
    let (failure, _) = start_refused(retry_after(429, 30, refusal("rate_limited", "slow")));
    assert!(failure.message.contains("30 seconds"), "{failure}");
}

#[test]
fn a_bad_request_says_the_servers_error() {
    let (failure, _) = start_refused(answer(400, refusal("bad_request", "team: too long")));
    assert!(failure.message.contains("team: too long"), "{failure}");
}

#[test]
fn a_start_with_no_answer_names_the_warden_url() {
    let (failure, url) = start_refused(Step::Refuse);
    assert!(failure.message.contains(url.as_str()), "{failure}");
}

#[test]
fn a_500_with_a_body_that_is_not_json_names_the_status() {
    let (failure, _) = start_refused(answer(500, "<html>oops</html>".to_owned()));
    assert!(failure.message.contains("500"), "{failure}");
}

#[test]
fn a_keyring_that_fails_to_write_after_the_token_is_issued_keeps_nothing() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    let keyring = FakeKeyring::failing_to_write("the collection is locked");
    let clock = TestClock::default();
    let ran = login_as(&sandbox, &keyring, &clock);
    let failure = ran.result.unwrap_err();
    assert_eq!(failure.code, 1);
    assert!(failure.message.contains("issued"), "{failure}");
    assert!(failure.message.contains("couldn't keep it"), "{failure}");
    assert!(
        failure.message.contains("the collection is locked"),
        "{failure}"
    );
    assert!(!failure.message.contains(TOKEN), "{failure}");
    assert!(!sandbox.paths.device_file().exists());
}

#[test]
fn a_keyring_that_fails_to_write_says_a_device_may_be_registered_on_warden() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    let keyring = FakeKeyring::failing_to_write("the collection is locked");
    let failure = login_as(&sandbox, &keyring, &TestClock::default())
        .result
        .unwrap_err();
    assert!(
        failure
            .message
            .contains("may have been registered on Warden"),
        "{failure}"
    );
    assert!(!failure.message.contains("Nothing is linked"), "{failure}");
}

#[test]
fn a_device_json_that_cannot_be_written_on_a_second_login_leaves_nothing_linked() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(201, issued("dev_first", "wdt_first")),
        answer(201, started(600, 5)),
        answer(201, issued("dev_second", "wdt_second")),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    assert_eq!(login_as(&sandbox, &keyring, &clock).result, Ok(()));
    // A folder where device.json's new copy goes: the second save can't write it.
    std::fs::create_dir(sandbox.paths.device_file().with_extension("json.new")).unwrap();

    let failure = login_as(&sandbox, &keyring, &clock).result.unwrap_err();

    assert!(
        failure
            .message
            .contains("may have been registered on Warden"),
        "{failure}"
    );
    // Neither the new token nor the first login's device.json is left: status mustn't say linked with no token.
    assert_eq!(keyring.token(stub.url.as_str()), None);
    assert_eq!(LinkedDevice::load(&sandbox.paths), Ok(None));
}

#[test]
fn a_token_answer_cut_off_mid_body_stops_saying_a_device_may_be_registered_not_expired() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        Step::CutOff(201, issued(DEVICE_ID, TOKEN)),
        answer(404, refusal("no_such_code", "no such code")),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let failure = login_as(&sandbox, &keyring, &clock).result.unwrap_err();
    assert!(
        failure
            .message
            .contains("may have been registered on Warden"),
        "{failure}"
    );
    assert!(!failure.message.contains("expired"), "{failure}");
    assert!(failure.message.contains("guard-local login"), "{failure}");
    assert_eq!(
        stub.asked().len(),
        2,
        "no poll after the cut-off token answer"
    );
    assert_nothing_kept(&sandbox, &keyring, &stub);
}

#[test]
fn a_pending_answer_cut_off_mid_body_is_polled_again() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        Step::CutOff(202, "{\"waiting\":true}".to_owned()),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_as(&sandbox, &keyring, &clock);
    assert_eq!(ran.result, Ok(()), "{}", ran.err);
    assert_eq!(keyring.token(stub.url.as_str()), Some(TOKEN.to_owned()));
}

#[test]
fn a_redirect_is_not_followed_and_says_the_warden_url_redirects() {
    let other = Stub::start(vec![answer(201, issued(DEVICE_ID, TOKEN))]);
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        Step::Answer(
            308,
            vec![("Location", format!("{}{POLL_PATH}", other.url))],
            String::new(),
        ),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let failure = login_as(&sandbox, &keyring, &clock).result.unwrap_err();
    assert!(failure.message.contains("redirects"), "{failure}");
    assert!(failure.message.contains("308"), "{failure}");
    assert!(other.asked().is_empty(), "it followed the redirect");
    assert_nothing_kept(&sandbox, &keyring, &stub);
}

/// Runs `login` with `request`, against a stub with no answers, and returns its failure: none of these may
/// reach Warden.
fn refused_before_any_request(
    sandbox: Option<&Sandbox>,
    request: Request,
    keyring: &FakeKeyring,
) -> Failure {
    let stub = Stub::start(Vec::new());
    let own;
    let sandbox = match sandbox {
        Some(sandbox) => sandbox,
        None => {
            own = installed(&stub.url);
            &own
        }
    };
    let ran = login_with(sandbox, request, keyring, &TestClock::default());
    assert!(
        stub.asked().is_empty(),
        "it asked Warden: {:?}",
        stub.asked()
    );
    let failure = ran.result.unwrap_err();
    assert_eq!(failure.code, 1, "{failure}");
    failure
}

#[test]
fn as_root_it_is_refused_before_any_request() {
    let keyring = FakeKeyring::new();
    let failure = refused_before_any_request(
        None,
        Request {
            as_root: true,
            ..request(Some(TEAM), Some("company"))
        },
        &keyring,
    );
    assert!(failure.message.contains("root"), "{failure}");
    assert!(keyring.calls().is_empty());
}

#[test]
fn with_no_config_it_says_not_set_up_naming_the_install_command() {
    let sandbox = empty_sandbox();
    let keyring = FakeKeyring::new();
    let failure = refused_before_any_request(
        Some(&sandbox),
        request(Some(TEAM), Some("company")),
        &keyring,
    );
    assert!(failure.message.contains("not set up"), "{failure}");
    assert!(
        failure.message.contains("guard-local service install"),
        "{failure}"
    );
    assert!(keyring.calls().is_empty());
}

#[test]
fn with_an_invalid_config_it_says_not_set_up_naming_the_file() {
    let sandbox = empty_sandbox();
    std::fs::create_dir_all(sandbox.paths.config_dir()).unwrap();
    std::fs::write(sandbox.paths.config_file(), "{}").unwrap();
    let failure = refused_before_any_request(
        Some(&sandbox),
        request(Some(TEAM), Some("company")),
        &FakeKeyring::new(),
    );
    assert!(failure.message.contains("not set up"), "{failure}");
    assert!(failure.message.contains("config.json"), "{failure}");
}

#[test]
fn a_missing_or_malformed_team_is_refused_naming_the_flag() {
    for team in [
        None,
        Some(""),
        Some("org test!"),
        Some(&"a".repeat(129)[..]),
    ] {
        let failure =
            refused_before_any_request(None, request(team, Some("company")), &FakeKeyring::new());
        assert!(failure.message.contains("--team"), "{team:?}: {failure}");
    }
}

#[test]
fn no_kind_and_no_terminal_is_refused_naming_the_flag() {
    let failure = refused_before_any_request(None, request(Some(TEAM), None), &FakeKeyring::new());
    assert!(failure.message.contains("--kind"), "{failure}");
}

#[test]
fn a_kind_flag_that_is_neither_is_refused_naming_the_flag() {
    let failure = refused_before_any_request(
        None,
        request(Some(TEAM), Some("laptop")),
        &FakeKeyring::new(),
    );
    assert!(failure.message.contains("--kind"), "{failure}");
}

#[test]
fn a_keyring_that_does_not_answer_is_refused_before_any_request() {
    let keyring = FakeKeyring::not_answering("no Secret Service on the session bus");
    let failure = refused_before_any_request(None, request(Some(TEAM), Some("company")), &keyring);
    assert!(failure.message.contains("keyring"), "{failure}");
    assert!(
        failure
            .message
            .contains("no Secret Service on the session bus"),
        "{failure}"
    );
}

#[test]
fn a_keyring_that_does_not_answer_is_refused_before_the_kind_is_asked() {
    let keyring = FakeKeyring::not_answering("no Secret Service on the session bus");
    let mut terminal: &[u8] = b"Personal\n";
    let failure = refused_before_any_request(
        None,
        Request {
            terminal: Some(&mut terminal),
            ..request(Some(TEAM), None)
        },
        &keyring,
    );
    assert!(failure.message.contains("keyring"), "{failure}");
    assert_eq!(
        terminal, b"Personal\n",
        "it read the kind before checking the keyring"
    );
}

#[test]
fn with_no_kind_flag_it_asks_on_the_terminal() {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let mut terminal: &[u8] = b"Personal\n";
    let ran = login_with(
        &sandbox,
        Request {
            terminal: Some(&mut terminal),
            ..request(Some(TEAM), None)
        },
        &keyring,
        &clock,
    );
    assert_eq!(ran.result, Ok(()));
    assert!(ran.out.starts_with(KIND_QUESTION), "{}", ran.out);
    assert_eq!(stub.asked()[0].body["kind"], "personal");
}

#[test]
fn the_kind_prompt_takes_either_word_or_its_letter_in_any_case_and_asks_again_after_anything_else()
{
    for (answer, kind) in [
        ("company", DeviceKind::Company),
        ("Personal", DeviceKind::Personal),
        ("c", DeviceKind::Company),
        ("P", DeviceKind::Personal),
    ] {
        let input = format!("laptop\n{answer}\n");
        let mut out = Vec::new();
        let got = ask_kind(&mut input.as_bytes(), &mut out).unwrap();
        assert_eq!(got, kind, "{answer}");
        let out = String::from_utf8(out).unwrap();
        assert_eq!(out.matches(KIND_QUESTION).count(), 2, "{out}");
    }
}

#[test]
fn the_kind_prompt_with_no_answer_stops_naming_the_flag() {
    let failure = ask_kind(&mut "laptop\n".as_bytes(), &mut Vec::new()).unwrap_err();
    assert!(failure.message.contains("--kind"), "{failure}");
}
