//! The schedule on a fake clock (each round called at a chosen time), behind a fake Warden and `FakeKeyring`.

use std::cell::RefCell;
use std::collections::{BTreeMap, VecDeque};

use super::*;
use crate::origin::parse_origin;
use crate::test_support::laptop::{ORG_A, ORG_B, TempLaptop};
use crate::token_store::fake::FakeKeyring;

const TOKEN: &str = "wdt_secret_device_token";
const NEW_TOKEN: &str = "wdt_secret_new_token";
const WARDEN: &str = "https://warden.test";

const HB: u64 = HEARTBEAT_INTERVAL.as_secs();
const HOUR: u64 = REPORT_INTERVAL.as_secs();
const DAY: u64 = 24 * HOUR;

/// One request the fake Warden was sent.
#[derive(Debug, Clone)]
struct Sent {
    at: u64,
    method: &'static str,
    path: String,
    warden: String,
    token: String,
    body: Option<serde_json::Value>,
}

impl Sent {
    fn line(&self) -> String {
        format!("{} {} {}", self.at, self.method, self.path)
    }
}

/// A Warden that answers each path from its queue, then with that path's usual answer: the Device's kind, a profile
/// allowing org A, and 204 to reports and heartbeats.
struct FakeWarden {
    kind: RefCell<DeviceKind>,
    queued: RefCell<BTreeMap<&'static str, VecDeque<Result<Reply, RequestError>>>>,
    sent: RefCell<Vec<Sent>>,
    now: RefCell<u64>,
}

fn reply(status: u16, body: &str) -> Reply {
    Reply {
        status,
        retry_after: None,
        body: body.as_bytes().to_vec(),
    }
}

fn refusal(status: u16, code: &str, error: &str) -> Result<Reply, RequestError> {
    let body = serde_json::to_string(&DeviceApiError {
        code: Some(code.to_owned()),
        error: error.try_into().unwrap(),
    })
    .unwrap();
    Ok(reply(status, &body))
}

fn held(seconds: u64) -> Result<Reply, RequestError> {
    let mut held = refusal(429, "rate_limited", "Too many requests").unwrap();
    held.retry_after = Some(seconds);
    Ok(held)
}

fn no_answer() -> Result<Reply, RequestError> {
    Err(RequestError::NoAnswer(format!(
        "no answer from {WARDEN}/api/v1/device: connection refused"
    )))
}

impl FakeWarden {
    fn new(kind: DeviceKind) -> FakeWarden {
        FakeWarden {
            kind: RefCell::new(kind),
            queued: RefCell::new(BTreeMap::new()),
            sent: RefCell::new(Vec::new()),
            now: RefCell::new(0),
        }
    }

    fn queue(&self, path: &'static str, answer: Result<Reply, RequestError>) {
        self.queued
            .borrow_mut()
            .entry(path)
            .or_default()
            .push_back(answer);
    }

    fn usual(&self, path: &str) -> Result<Reply, RequestError> {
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
                    langfuse: None,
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
    ) -> Result<Reply, RequestError> {
        self.sent.borrow_mut().push(Sent {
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
        self.sent.borrow().iter().map(Sent::line).collect()
    }

    fn lines_to(&self, path: &str) -> Vec<String> {
        self.lines()
            .into_iter()
            .filter(|line| line.ends_with(path))
            .collect()
    }

    fn reports(&self) -> Vec<serde_json::Value> {
        self.sent
            .borrow()
            .iter()
            .filter(|sent| sent.path == REPORTS_PATH)
            .map(|sent| sent.body.clone().unwrap())
            .collect()
    }
}

impl DeviceApi for FakeWarden {
    fn get(&self, warden: &Origin, path: &str, token: &str) -> Result<Reply, RequestError> {
        self.answer("GET", warden, path, token, None)
    }

    fn post_with_token(
        &self,
        warden: &Origin,
        path: &str,
        token: &str,
        json: Option<&[u8]>,
    ) -> Result<Reply, RequestError> {
        self.answer("POST", warden, path, token, json)
    }
}

/// A laptop under a temp root, with Claude Code signed in to `org`, a fake keyring, a fake Warden that says the
/// Device is `kind`, and everything the schedule has logged.
struct Laptop {
    machine: TempLaptop,
    keyring: FakeKeyring,
    warden: FakeWarden,
    log: RefCell<Vec<u8>>,
}

impl Laptop {
    fn new(kind: DeviceKind, org: &str) -> Laptop {
        Laptop {
            machine: TempLaptop::signed_in_to(org),
            keyring: FakeKeyring::new(),
            warden: FakeWarden::new(kind),
            log: RefCell::new(Vec::new()),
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
            shell_base_url: None,
            claude_config_dir: None,
            shell_telemetry: Some(Vec::new()),
        }
        .save(&self.machine.paths)
        .unwrap();
        self.keyring.save(&warden(), token).unwrap();
    }

    fn reporter(&self) -> Reporter<'_> {
        Reporter::new(
            Setup {
                paths: &self.machine.paths,
                warden: warden(),
                api: &self.warden,
                tokens: &self.keyring,
                binary: self.machine.binary(),
                org_var: None,
                intervals: Intervals::default(),
            },
            Duration::ZERO,
        )
    }

    /// Runs `reporter`'s rounds from `from` until `until` seconds, sleeping as long as each round says, and checks
    /// the token never reached the log. Returns when the next round would come.
    fn run(&self, reporter: &mut Reporter, from: u64, until: u64) -> u64 {
        let mut now = from;
        while now <= until {
            *self.warden.now.borrow_mut() = now;
            let wait = reporter.round(Duration::from_secs(now), &mut *self.log.borrow_mut());
            assert!(wait > Duration::ZERO, "a round at {now} asked for no wait");
            now += wait.as_secs();
        }
        let log = self.log();
        for token in [TOKEN, NEW_TOKEN] {
            assert!(!log.contains(token), "the token reached the log: {log}");
        }
        now
    }

    /// Runs a new schedule, started at 0, until `until` seconds.
    fn run_from_start(&self, until: u64) -> u64 {
        self.run(&mut self.reporter(), 0, until)
    }

    fn log(&self) -> String {
        String::from_utf8(self.log.borrow().clone()).unwrap()
    }
}

fn warden() -> Origin {
    parse_origin(WARDEN).unwrap()
}

fn count(haystack: &str, needle: &str) -> usize {
    haystack.matches(needle).count()
}

#[test]
fn a_report_at_start_a_heartbeat_every_interval_and_a_report_every_hour() {
    let laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.run_from_start(HOUR);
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
    for sent in laptop.warden.sent.borrow().iter() {
        assert_eq!(sent.token, TOKEN, "{}", sent.line());
        assert_eq!(sent.warden, WARDEN, "{}", sent.line());
    }
    assert_eq!(laptop.log(), "");
}

#[test]
fn the_kind_comes_from_warden_and_a_personal_device_reads_its_profile_before_it_reports() {
    // device.json says Company; Warden says Personal, and Warden wins. What the report then lists is the report
    // module's tests.
    let laptop = Laptop::linked(DeviceKind::Personal, ORG_B);
    laptop.run_from_start(0);
    assert_eq!(
        laptop.warden.lines(),
        [
            "0 GET /api/v1/device",
            "0 GET /api/v1/device/profile",
            "0 POST /api/v1/device/reports"
        ]
    );
}

#[test]
fn a_personal_device_whose_profile_cannot_be_read_sends_no_report() {
    let answers: [(&str, Result<Reply, RequestError>); 4] = [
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
        let laptop = Laptop::linked(DeviceKind::Personal, ORG_A);
        laptop.warden.queue(PROFILE_PATH, answer);
        let next = laptop.run_from_start(0);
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
        laptop.run_from_start(0);
        assert_eq!(laptop.warden.reports().len(), 1, "{name}");
    }
}

#[test]
fn not_linked_sends_nothing_says_so_once_and_reports_the_round_after_a_login() {
    let laptop = Laptop::new(DeviceKind::Company, ORG_B);
    let mut reporter = laptop.reporter();
    let next = laptop.run(&mut reporter, 0, 3 * HB);
    assert!(laptop.warden.lines().is_empty());
    assert_eq!(count(&laptop.log(), NOT_LINKED), 1, "{}", laptop.log());

    laptop.log_in(TOKEN);
    laptop.run(&mut reporter, next, next);
    assert_eq!(
        laptop.warden.lines(),
        [
            format!("{next} GET /api/v1/device"),
            format!("{next} POST /api/v1/device/reports")
        ]
    );
}

#[test]
fn a_device_json_with_no_token_in_the_keyring_is_not_linked() {
    let laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.keyring.delete(&warden()).unwrap();
    laptop.run_from_start(2 * HB);
    assert!(laptop.warden.lines().is_empty());
    assert_eq!(count(&laptop.log(), NOT_LINKED), 1, "{}", laptop.log());
}

#[test]
fn a_keyring_that_does_not_answer_sends_nothing_and_says_why() {
    let mut laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.keyring.no_answer = Some("the Secret Service isn't running".to_owned());
    laptop.run_from_start(0);
    assert!(laptop.warden.lines().is_empty());
    let log = laptop.log();
    assert!(log.contains("the keyring didn't answer"), "{log}");
    assert!(log.contains("the Secret Service isn't running"), "{log}");
}

#[test]
fn a_401_on_a_report_stops_sends_with_that_token_until_a_new_login() {
    let laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(
        REPORTS_PATH,
        refusal(401, "bad_token", "Not a valid Device token"),
    );
    let mut reporter = laptop.reporter();
    let next = laptop.run(&mut reporter, 0, 4 * HB);
    assert_eq!(
        laptop.warden.lines(),
        ["0 GET /api/v1/device", "0 POST /api/v1/device/reports"],
        "nothing more with the refused token, not even a heartbeat"
    );
    let log = laptop.log();
    assert_eq!(count(&log, "no longer valid"), 1, "{log}");
    assert!(log.contains("guard-local login"), "{log}");
    assert!(log.contains("401 Unauthorized"), "{log}");

    laptop.keyring.save(&warden(), NEW_TOKEN).unwrap();
    laptop.run(&mut reporter, next, next);
    let sent = laptop.warden.sent.borrow().clone();
    assert_eq!(sent.len(), 4, "{:?}", laptop.warden.lines());
    assert!(sent[2..].iter().all(|sent| sent.token == NEW_TOKEN));
    assert_eq!(sent[3].path, REPORTS_PATH);
}

#[test]
fn a_401_on_a_heartbeat_stops_sends_with_that_token_until_a_new_login() {
    let laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(
        HEARTBEAT_PATH,
        refusal(401, "bad_token", "Not a valid Device token"),
    );
    let mut reporter = laptop.reporter();
    let next = laptop.run(&mut reporter, 0, HOUR + HB);
    assert_eq!(
        laptop.warden.lines(),
        [
            "0 GET /api/v1/device",
            "0 POST /api/v1/device/reports",
            &format!("{HB} POST /api/v1/device/heartbeat"),
        ],
        "no report at the hour either"
    );
    assert_eq!(
        count(&laptop.log(), "no longer valid"),
        1,
        "{}",
        laptop.log()
    );

    laptop.keyring.save(&warden(), NEW_TOKEN).unwrap();
    laptop.run(&mut reporter, next, next);
    assert_eq!(laptop.warden.reports().len(), 2);
}

#[test]
fn a_429_with_retry_after_900_holds_that_route_for_900_seconds() {
    let laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(REPORTS_PATH, held(900));
    laptop.run_from_start(900);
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

    let laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(HEARTBEAT_PATH, held(900));
    laptop.run_from_start(1200);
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
fn a_429_with_the_largest_retry_after_holds_that_route_for_a_day_and_keeps_running() {
    // Refused at 300 s, not at 0, so the wait is added to a time past zero.
    let laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(HEARTBEAT_PATH, held(u64::MAX));
    laptop.run_from_start(HB + DAY);
    assert_eq!(
        laptop.warden.lines_to(HEARTBEAT_PATH),
        [
            format!("{HB} POST /api/v1/device/heartbeat"),
            format!("{} POST /api/v1/device/heartbeat", HB + DAY)
        ]
    );
    assert!(
        laptop.log().contains(&format!("for {DAY} s")),
        "{}",
        laptop.log()
    );
}

#[test]
fn a_429_whose_retry_after_is_shorter_than_a_round_waits_for_the_next_round() {
    let laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(DEVICE_PATH, held(10));
    laptop.run_from_start(HB);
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
    let answers: [(&str, Result<Reply, RequestError>, &str); 3] = [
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
            let laptop = Laptop::linked(DeviceKind::Company, ORG_B);
            laptop.warden.queue(path, answer.clone());
            laptop.run_from_start(2 * HB);
            let log = laptop.log();
            assert!(log.contains(said), "{name} on {path}: {log}");
            assert!(
                log.contains("trying again next round"),
                "{name} on {path}: {log}"
            );
            // The refused one, then its retry a round later (a report at 300, a heartbeat at 600).
            assert_eq!(laptop.warden.lines_to(path).len(), 2, "{name} on {path}");
        }
    }
}

#[test]
fn a_report_refused_with_403_is_logged_and_tried_next_round() {
    let laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    laptop.warden.queue(
        REPORTS_PATH,
        refusal(
            403,
            "no_laptop_profile",
            "This person holds no Laptop profile",
        ),
    );
    laptop.run_from_start(HB);
    assert!(laptop.log().contains("403 Forbidden"), "{}", laptop.log());
    assert_eq!(laptop.warden.reports().len(), 2);
}

#[test]
fn a_binary_it_cannot_hash_sends_no_report_and_says_so() {
    let laptop = Laptop::linked(DeviceKind::Company, ORG_B);
    std::fs::remove_file(laptop.machine.binary()).unwrap();
    laptop.run_from_start(0);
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
