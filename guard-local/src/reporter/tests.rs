//! The schedule on a fake clock (each round called at a chosen time), behind a fake Warden and `FakeKeyring`.

use std::cell::RefCell;
use std::collections::{BTreeMap, VecDeque};

use super::*;
use crate::device_api::DeviceAgentLoginAgent;
use crate::origin::parse_origin;
use crate::token_store::fake::FakeKeyring;

const TOKEN: &str = "wdt_secret_device_token";
const NEW_TOKEN: &str = "wdt_secret_new_token";
const ORG_A: &str = "0f1e2d3c-4b5a-4968-8776-655443322110";
const ORG_B: &str = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const WARDEN: &str = "https://warden.test";

const HB: u64 = HEARTBEAT_INTERVAL.as_secs();
const HOUR: u64 = REPORT_INTERVAL.as_secs();

/// One request the fake Warden was sent.
#[derive(Debug, Clone)]
struct Call {
    at: u64,
    method: &'static str,
    path: String,
    warden: String,
    token: String,
    body: Option<serde_json::Value>,
}

impl Call {
    fn line(&self) -> String {
        format!("{} {} {}", self.at, self.method, self.path)
    }
}

/// A Warden that answers each path from its queue, then with that path's usual answer: the Device's kind, a profile
/// allowing org A, and 204 to reports and heartbeats.
struct FakeWarden {
    kind: RefCell<DeviceKind>,
    queued: RefCell<BTreeMap<&'static str, VecDeque<Result<Reply, PostError>>>>,
    calls: RefCell<Vec<Call>>,
    now: RefCell<u64>,
}

fn reply(status: u16, body: &str) -> Reply {
    Reply {
        status,
        retry_after: None,
        body: body.as_bytes().to_vec(),
    }
}

fn refusal(status: u16, code: &str, error: &str) -> Result<Reply, PostError> {
    let body = serde_json::to_string(&DeviceApiError {
        code: Some(code.to_owned()),
        error: error.try_into().unwrap(),
    })
    .unwrap();
    Ok(reply(status, &body))
}

fn held(seconds: u64) -> Result<Reply, PostError> {
    let mut held = refusal(429, "rate_limited", "Too many requests").unwrap();
    held.retry_after = Some(seconds);
    Ok(held)
}

fn no_answer() -> Result<Reply, PostError> {
    Err(PostError::NoAnswer(format!(
        "no answer from {WARDEN}/api/v1/device: connection refused"
    )))
}

impl FakeWarden {
    fn new(kind: DeviceKind) -> FakeWarden {
        FakeWarden {
            kind: RefCell::new(kind),
            queued: RefCell::new(BTreeMap::new()),
            calls: RefCell::new(Vec::new()),
            now: RefCell::new(0),
        }
    }

    fn queue(&self, path: &'static str, answer: Result<Reply, PostError>) {
        self.queued
            .borrow_mut()
            .entry(path)
            .or_default()
            .push_back(answer);
    }

    fn usual(&self, path: &str) -> Result<Reply, PostError> {
        match path {
            DEVICE_PATH => Ok(reply(
                200,
                &serde_json::to_string(&DeviceBody {
                    device_id: "dev_1".try_into().unwrap(),
                    kind: *self.kind.borrow(),
                    last_seen_at: None,
                })
                .unwrap(),
            )),
            PROFILE_PATH => Ok(reply(
                200,
                &serde_json::to_string(&DeviceProfileBody {
                    allowed_orgs: vec![ORG_A.try_into().unwrap()],
                })
                .unwrap(),
            )),
            _ => Ok(reply(204, "")),
        }
    }

    fn answer(
        &self,
        method: &'static str,
        warden: &Origin,
        path: &str,
        token: &str,
        json: Option<&[u8]>,
    ) -> Result<Reply, PostError> {
        self.calls.borrow_mut().push(Call {
            at: *self.now.borrow(),
            method,
            path: path.to_owned(),
            warden: warden.to_string(),
            token: token.to_owned(),
            body: json.map(|json| serde_json::from_slice(json).unwrap()),
        });
        let queued = self
            .queued
            .borrow_mut()
            .get_mut(path)
            .and_then(VecDeque::pop_front);
        queued.unwrap_or_else(|| self.usual(path))
    }

    fn lines(&self) -> Vec<String> {
        self.calls.borrow().iter().map(Call::line).collect()
    }

    fn reports(&self) -> Vec<serde_json::Value> {
        self.calls
            .borrow()
            .iter()
            .filter(|call| call.path == REPORTS_PATH)
            .map(|call| call.body.clone().unwrap())
            .collect()
    }
}

impl DeviceApi for FakeWarden {
    fn get(&self, warden: &Origin, path: &str, token: &str) -> Result<Reply, PostError> {
        self.answer("GET", warden, path, token, None)
    }

    fn post_with_token(
        &self,
        warden: &Origin,
        path: &str,
        token: &str,
        json: Option<&[u8]>,
    ) -> Result<Reply, PostError> {
        self.answer("POST", warden, path, token, json)
    }
}

/// A laptop under a temp root: Guard Local's binary (a temp file), and Claude Code signed in to `org`.
struct Laptop {
    root: tempfile::TempDir,
    paths: Paths,
    keyring: FakeKeyring,
    warden: FakeWarden,
    log: Vec<u8>,
}

impl Laptop {
    fn new(kind: DeviceKind, org: &str) -> Laptop {
        let root = tempfile::tempdir().unwrap();
        let paths = Paths::at(root.path().join("home")).unwrap();
        std::fs::create_dir_all(paths.root()).unwrap();
        std::fs::write(root.path().join("guard-local"), "abc").unwrap();
        std::fs::write(
            paths.claude_json(),
            format!(r#"{{"oauthAccount":{{"organizationUuid":"{org}"}}}}"#),
        )
        .unwrap();
        Laptop {
            root,
            paths,
            keyring: FakeKeyring::new(),
            warden: FakeWarden::new(kind),
            log: Vec::new(),
        }
    }

    /// Linked, as `guard-local login` leaves it: `device.json` (saying Company, whatever Warden says) and the token.
    fn linked(kind: DeviceKind, org: &str) -> Laptop {
        let laptop = Laptop::new(kind, org);
        laptop.log_in(TOKEN);
        laptop
    }

    fn log_in(&self, token: &str) {
        LinkedDevice {
            device_id: "dev_1".to_owned(),
            kind: DeviceKind::Company,
            team: "org_test".to_owned(),
        }
        .save(&self.paths)
        .unwrap();
        self.keyring.save(&warden(), token).unwrap();
    }

    fn reporter(&self) -> Reporter<'_> {
        Reporter::new(
            Setup {
                paths: &self.paths,
                warden: warden(),
                api: &self.warden,
                tokens: &self.keyring,
                binary: self.root.path().join("guard-local"),
                org_var: None,
                intervals: Intervals::default(),
            },
            Duration::ZERO,
        )
    }

    fn log(&self) -> String {
        String::from_utf8(self.log.clone()).unwrap()
    }
}

fn warden() -> Origin {
    parse_origin(WARDEN).unwrap()
}

/// Runs `reporter`'s rounds from `from` until `until` seconds, sleeping as long as each round says; returns when
/// the next round would come.
fn run(
    reporter: &mut Reporter,
    warden: &FakeWarden,
    log: &mut Vec<u8>,
    from: u64,
    until: u64,
) -> u64 {
    let mut now = from;
    while now <= until {
        *warden.now.borrow_mut() = now;
        let wait = reporter.round(Duration::from_secs(now), log);
        assert!(wait > Duration::ZERO, "a round at {now} asked for no wait");
        now += wait.as_secs();
    }
    now
}

/// Runs a laptop's schedule from 0 to `until`, checking the token never reached the log.
fn run_laptop(laptop: &mut Laptop, until: u64) -> u64 {
    let mut log = Vec::new();
    let next = {
        let mut reporter = laptop.reporter();
        run(&mut reporter, &laptop.warden, &mut log, 0, until)
    };
    laptop.log.extend(log);
    assert_token_never_logged(laptop);
    next
}

fn assert_token_never_logged(laptop: &Laptop) {
    let log = laptop.log();
    for token in [TOKEN, NEW_TOKEN] {
        assert!(!log.contains(token), "the token reached the log: {log}");
    }
}

fn count(haystack: &str, needle: &str) -> usize {
    haystack.matches(needle).count()
}

#[test]
fn a_report_at_start_a_heartbeat_every_interval_and_a_report_every_hour() {
    let mut laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    run_laptop(&mut laptop, HOUR);
    let mut expected = vec![
        "0 GET /api/v1/device".to_owned(),
        "0 POST /api/v1/device/reports".to_owned(),
    ];
    for at in (HB..HOUR).step_by(HB as usize) {
        expected.push(format!("{at} POST /api/v1/device/heartbeat"));
    }
    // At the hour both are due; the accepted report stands in for that heartbeat.
    expected.push(format!("{HOUR} GET /api/v1/device"));
    expected.push(format!("{HOUR} POST /api/v1/device/reports"));
    assert_eq!(laptop.warden.lines(), expected);
    for call in laptop.warden.calls.borrow().iter() {
        assert_eq!(call.token, TOKEN, "{}", call.line());
        assert_eq!(call.warden, WARDEN, "{}", call.line());
    }
    assert_eq!(laptop.log(), "");
}

#[test]
fn a_company_report_lists_claude_code_with_its_org() {
    let mut laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    run_laptop(&mut laptop, 0);
    let reports = laptop.warden.reports();
    assert_eq!(reports.len(), 1);
    let report: crate::device_api::DeviceReportBody =
        serde_json::from_value(reports[0].clone()).unwrap();
    assert_eq!(report.agents.len(), 1);
    assert_eq!(report.agents[0].agent, DeviceAgentLoginAgent::ClaudeCode);
    assert_eq!(
        report.agents[0].login_org.as_deref().map(String::as_str),
        Some(ORG_B)
    );
}

#[test]
fn the_kind_comes_from_warden_and_a_personal_device_sends_only_allowed_orgs() {
    // device.json says Company; Warden says Personal, and Warden wins.
    let mut laptop = Laptop::linked(DeviceKind::Personal, ORG_B);
    run_laptop(&mut laptop, 0);
    assert_eq!(
        laptop.warden.lines(),
        [
            "0 GET /api/v1/device",
            "0 GET /api/v1/device/profile",
            "0 POST /api/v1/device/reports"
        ]
    );
    let reports = laptop.warden.reports();
    assert_eq!(reports[0]["agents"], serde_json::json!([]));
    assert!(!reports[0].to_string().contains(ORG_B), "{}", reports[0]);

    let mut laptop = Laptop::linked(DeviceKind::Personal, ORG_A);
    run_laptop(&mut laptop, 0);
    assert_eq!(
        laptop.warden.reports()[0]["agents"],
        serde_json::json!([{ "agent": "claude-code", "login_org": ORG_A }])
    );
}

#[test]
fn a_personal_device_whose_profile_cannot_be_read_sends_no_report() {
    let answers: [(&str, Result<Reply, PostError>); 4] = [
        (
            "403",
            refusal(
                403,
                "no_laptop_profile",
                "This person holds no Laptop profile",
            ),
        ),
        ("500", Ok(reply(500, "oops"))),
        ("no answer", no_answer()),
        (
            "a body that doesn't parse",
            Ok(reply(200, r#"{"allowed":"all"}"#)),
        ),
    ];
    for (name, answer) in answers {
        let mut laptop = Laptop::linked(DeviceKind::Personal, ORG_A);
        laptop.warden.queue(PROFILE_PATH, answer);
        let next = run_laptop(&mut laptop, 0);
        assert_eq!(
            laptop.warden.lines(),
            ["0 GET /api/v1/device", "0 GET /api/v1/device/profile"],
            "{name}"
        );
        assert!(laptop.warden.reports().is_empty(), "{name}");
        assert!(
            laptop.log().contains("no report this round"),
            "{name}: {}",
            laptop.log()
        );
        assert_eq!(next, HB, "{name}: tried again next round");
        // And next round, with the profile back, the report goes.
        let mut log = Vec::new();
        let mut reporter = laptop.reporter();
        run(&mut reporter, &laptop.warden, &mut log, 0, 0);
        assert_eq!(laptop.warden.reports().len(), 1, "{name}");
    }
}

#[test]
fn not_linked_sends_nothing_says_so_once_and_reports_the_round_after_a_login() {
    let mut laptop = Laptop::new(DeviceKind::Company, ORG_B);
    let mut log = Vec::new();
    let mut reporter = laptop.reporter();
    let next = run(&mut reporter, &laptop.warden, &mut log, 0, 3 * HB);
    assert!(laptop.warden.lines().is_empty());
    let said = String::from_utf8(log.clone()).unwrap();
    assert_eq!(count(&said, NOT_LINKED), 1, "{said}");

    laptop.log_in(TOKEN);
    run(&mut reporter, &laptop.warden, &mut log, next, next);
    assert_eq!(
        laptop.warden.lines(),
        [
            format!("{next} GET /api/v1/device"),
            format!("{next} POST /api/v1/device/reports")
        ]
    );
    drop(reporter);
    laptop.log.extend(log);
    assert_token_never_logged(&laptop);
}

#[test]
fn a_device_json_with_no_token_in_the_keyring_is_not_linked() {
    let mut laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.keyring.delete(&warden()).unwrap();
    run_laptop(&mut laptop, 2 * HB);
    assert!(laptop.warden.lines().is_empty());
    assert_eq!(count(&laptop.log(), NOT_LINKED), 1, "{}", laptop.log());
}

#[test]
fn a_keyring_that_does_not_answer_sends_nothing_and_says_why() {
    let mut laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.keyring.no_answer = Some("the Secret Service isn't running".to_owned());
    run_laptop(&mut laptop, 0);
    assert!(laptop.warden.lines().is_empty());
    let log = laptop.log();
    assert!(log.contains("the keyring didn't answer"), "{log}");
    assert!(log.contains("the Secret Service isn't running"), "{log}");
}

#[test]
fn a_401_on_a_report_stops_sends_with_that_token_until_a_new_login() {
    let mut laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(
        REPORTS_PATH,
        refusal(401, "bad_token", "Not a valid Device token"),
    );
    let mut log = Vec::new();
    let mut reporter = laptop.reporter();
    let next = run(&mut reporter, &laptop.warden, &mut log, 0, 4 * HB);
    assert_eq!(
        laptop.warden.lines(),
        ["0 GET /api/v1/device", "0 POST /api/v1/device/reports"],
        "nothing more with the refused token, not even a heartbeat"
    );
    let said = String::from_utf8(log.clone()).unwrap();
    assert_eq!(count(&said, "no longer valid"), 1, "{said}");
    assert!(said.contains("guard-local login"), "{said}");
    assert!(said.contains("401 Unauthorized"), "{said}");

    laptop.keyring.save(&warden(), NEW_TOKEN).unwrap();
    run(&mut reporter, &laptop.warden, &mut log, next, next);
    let calls = laptop.warden.calls.borrow().clone();
    assert_eq!(calls.len(), 4, "{:?}", laptop.warden.lines());
    assert!(calls[2..].iter().all(|call| call.token == NEW_TOKEN));
    assert_eq!(calls[3].path, REPORTS_PATH);
    drop(reporter);
    laptop.log.extend(log);
    assert_token_never_logged(&laptop);
}

#[test]
fn a_401_on_a_heartbeat_stops_sends_with_that_token_until_a_new_login() {
    let laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(
        HEARTBEAT_PATH,
        refusal(401, "bad_token", "Not a valid Device token"),
    );
    let mut log = Vec::new();
    let mut reporter = laptop.reporter();
    let next = run(&mut reporter, &laptop.warden, &mut log, 0, HOUR + HB);
    assert_eq!(
        laptop.warden.lines(),
        [
            "0 GET /api/v1/device",
            "0 POST /api/v1/device/reports",
            &format!("{HB} POST /api/v1/device/heartbeat"),
        ],
        "no report at the hour either"
    );
    let said = String::from_utf8(log.clone()).unwrap();
    assert_eq!(count(&said, "no longer valid"), 1, "{said}");

    laptop.keyring.save(&warden(), NEW_TOKEN).unwrap();
    run(&mut reporter, &laptop.warden, &mut log, next, next);
    assert_eq!(laptop.warden.reports().len(), 2);
    let said = String::from_utf8(log).unwrap();
    for token in [TOKEN, NEW_TOKEN] {
        assert!(!said.contains(token), "the token reached the log: {said}");
    }
}

#[test]
fn a_429_with_retry_after_900_holds_that_route_for_900_seconds() {
    let mut laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(REPORTS_PATH, held(900));
    run_laptop(&mut laptop, 900);
    assert_eq!(
        laptop.warden.lines(),
        [
            "0 GET /api/v1/device",
            "0 POST /api/v1/device/reports",
            "300 POST /api/v1/device/heartbeat",
            "600 POST /api/v1/device/heartbeat",
            "900 GET /api/v1/device",
            "900 POST /api/v1/device/reports",
        ],
        "the heartbeat isn't held; the report waits its 900 seconds"
    );
    assert!(
        laptop.log().contains("429 Too Many Requests"),
        "{}",
        laptop.log()
    );

    let mut laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(HEARTBEAT_PATH, held(900));
    run_laptop(&mut laptop, 1200);
    assert_eq!(
        laptop.warden.lines(),
        [
            "0 GET /api/v1/device",
            "0 POST /api/v1/device/reports",
            "300 POST /api/v1/device/heartbeat",
            "1200 POST /api/v1/device/heartbeat",
        ]
    );
}

#[test]
fn a_429_whose_retry_after_is_shorter_than_a_round_waits_for_the_next_round() {
    let mut laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(DEVICE_PATH, held(10));
    run_laptop(&mut laptop, HB);
    assert_eq!(
        laptop.warden.lines(),
        [
            "0 GET /api/v1/device",
            "300 GET /api/v1/device",
            "300 POST /api/v1/device/reports",
        ]
    );
}

#[test]
fn a_500_a_400_and_no_answer_each_log_the_status_and_retry_next_round() {
    let answers: [(&str, Result<Reply, PostError>, &str); 3] = [
        (
            "500",
            refusal(500, "internal", "Warden had a problem"),
            "500 Internal Server Error: Warden had a problem",
        ),
        (
            "400",
            refusal(400, "bad_request", "agents: Invalid input"),
            "400 Bad Request: agents: Invalid input",
        ),
        ("no answer", no_answer(), "connection refused"),
    ];
    for (name, answer, said) in answers {
        for path in [REPORTS_PATH, HEARTBEAT_PATH] {
            let mut laptop = Laptop::linked(DeviceKind::Company, ORG_B);
            laptop.warden.queue(path, answer.clone());
            run_laptop(&mut laptop, 2 * HB);
            let log = laptop.log();
            assert!(log.contains(said), "{name} on {path}: {log}");
            assert!(
                log.contains("trying again next round"),
                "{name} on {path}: {log}"
            );
            let sent = laptop
                .warden
                .lines()
                .into_iter()
                .filter(|line| line.ends_with(path))
                .count();
            // The refused one, then its retry a round later (a report at 300, a heartbeat at 600).
            assert_eq!(sent, 2, "{name} on {path}");
        }
    }
}

#[test]
fn a_report_refused_with_403_is_logged_and_tried_next_round() {
    let mut laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(
        REPORTS_PATH,
        refusal(
            403,
            "no_laptop_profile",
            "This person holds no Laptop profile",
        ),
    );
    run_laptop(&mut laptop, HB);
    assert!(laptop.log().contains("403 Forbidden"), "{}", laptop.log());
    assert_eq!(laptop.warden.reports().len(), 2);
}

#[test]
fn a_binary_it_cannot_hash_sends_no_report_and_says_so() {
    let mut laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    std::fs::remove_file(laptop.root.path().join("guard-local")).unwrap();
    run_laptop(&mut laptop, 0);
    assert!(laptop.warden.reports().is_empty());
    assert_eq!(
        count(&laptop.log(), "couldn't hash this binary"),
        1,
        "{}",
        laptop.log()
    );
}

#[test]
fn the_test_intervals_read_as_milliseconds() {
    assert_eq!(
        Intervals::parse_millis("2000, 500"),
        Some(Intervals {
            report: Duration::from_millis(2000),
            heartbeat: Duration::from_millis(500),
        })
    );
    assert_eq!(Intervals::parse_millis("2000"), None);
    assert_eq!(Intervals::parse_millis("a,b"), None);
}
