//! The Langfuse round on a fake clock behind a fake Device API and `FakeKeyring`, with the relay over real loopback
//! HTTP and `test_support`'s `Stub` as Langfuse.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::net::TcpListener;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;

use serde_json::json;

use super::relay::{NO_TARGET, RelayListen};
use super::testing::*;
use super::*;
use crate::device_api::{DeviceKind, DeviceProfileBody};
use crate::device_client::{Reply, RequestError};
use crate::origin::parse_origin;
use crate::reporter::HEARTBEAT_INTERVAL;
use crate::safeagents::SAFEAGENTS_PORT;
use crate::test_support::laptop::{ORG_A, ORG_B, TempLaptop};
use crate::test_support::warden_stub::{Stub, answer};
use crate::token_store::fake::FakeKeyring;

const WARDEN: &str = "https://warden.test";
const HB: u64 = HEARTBEAT_INTERVAL.as_secs();
const ACCEPTED: &str = r#"{"partialSuccess":{}}"#;

fn warden() -> Origin {
    parse_origin(WARDEN).unwrap()
}

fn reply(status: u16, body: &str) -> Result<Reply, RequestError> {
    Ok(Reply {
        status,
        retry_after: None,
        body: body.as_bytes().to_vec(),
    })
}

/// A 200 profile answer allowing org A, with this target or none.
fn profile(langfuse: Option<DeviceLangfuseTarget>) -> Result<Reply, RequestError> {
    let body = DeviceProfileBody {
        allowed_orgs: vec![ORG_A.try_into().unwrap()],
        langfuse,
    };
    let mut body = serde_json::to_value(body).unwrap();
    body["langfuse"] = body.get("langfuse").cloned().unwrap_or(json!(null));
    reply(200, &body.to_string())
}

fn with_target() -> Result<Reply, RequestError> {
    profile(Some(device_target(HOST, PUBLIC_KEY, SECRET_KEY)))
}

fn refusal(status: u16, code: &str, error: &str) -> Result<Reply, RequestError> {
    reply(status, &json!({ "code": code, "error": error }).to_string())
}

/// One profile read the fake Warden was sent.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Read {
    at: u64,
    warden: String,
    path: String,
    token: String,
}

/// A Device API that answers profile reads from its queue, then with a profile holding no target.
#[derive(Default)]
struct FakeWarden {
    now: Cell<u64>,
    queued: RefCell<VecDeque<Result<Reply, RequestError>>>,
    reads: RefCell<Vec<Read>>,
}

impl FakeWarden {
    fn answering(answers: Vec<Result<Reply, RequestError>>) -> FakeWarden {
        FakeWarden {
            queued: RefCell::new(answers.into()),
            ..FakeWarden::default()
        }
    }

    fn reads(&self) -> Vec<Read> {
        self.reads.borrow().clone()
    }
}

impl DeviceApi for FakeWarden {
    fn get(&self, warden: &Origin, path: &str, token: &str) -> Result<Reply, RequestError> {
        self.reads.borrow_mut().push(Read {
            at: self.now.get(),
            warden: warden.to_string(),
            path: path.to_owned(),
            token: token.to_owned(),
        });
        self.queued
            .borrow_mut()
            .pop_front()
            .unwrap_or_else(|| profile(None))
    }

    fn post_with_token(
        &self,
        _warden: &Origin,
        path: &str,
        _token: &str,
        _json: Option<&[u8]>,
    ) -> Result<Reply, RequestError> {
        panic!("the Langfuse round POSTed {path}: it only reads the profile");
    }
}

/// A clock that moves the fake Warden's time on at each sleep, and stops the run (a panic) after `sleeps` of them.
struct FakeClock<'a> {
    warden: &'a FakeWarden,
    sleeps: Cell<u32>,
}

impl Clock for FakeClock<'_> {
    fn now(&self) -> Duration {
        Duration::from_secs(self.warden.now.get())
    }

    fn sleep(&self, wait: Duration) {
        if self.sleeps.get() == 0 {
            panic!("the test's clock stops here");
        }
        self.sleeps.set(self.sleeps.get() - 1);
        self.warden.now.set(self.warden.now.get() + wait.as_secs());
    }
}

/// A linked Company laptop with a Device token in its keyring.
struct Laptop {
    machine: TempLaptop,
    keyring: FakeKeyring,
    log: SharedLog,
    /// What the round says to `model_path`.
    wiring: TraceWiring,
}

impl Laptop {
    fn linked() -> Laptop {
        let laptop = Laptop {
            machine: TempLaptop::signed_in_to(ORG_A),
            keyring: FakeKeyring::new(),
            log: SharedLog::default(),
            wiring: TraceWiring::default(),
        };
        LinkedDevice {
            device_id: "dev_1".to_owned(),
            kind: DeviceKind::Company,
            team: "org_test".to_owned(),
            shell_base_url: None,
            claude_config_dir: None,
            shell_telemetry: Some(Vec::new()),
        }
        .save(&laptop.machine.paths)
        .unwrap();
        laptop.keyring.save(&warden(), TOKEN).unwrap();
        laptop
    }

    fn round<'a>(
        &'a self,
        api: &'a FakeWarden,
        held: &HeldTarget,
        relay: Option<RelayListen>,
    ) -> LangfuseRound<'a> {
        LangfuseRound::new(
            Setup {
                paths: &self.machine.paths,
                warden: warden(),
                api,
                tokens: &self.keyring,
                interval: HEARTBEAT_INTERVAL,
            },
            held.clone(),
            self.wiring.clone(),
            relay,
        )
    }

    fn said(&self) -> String {
        self.log.text()
    }
}

/// Every file under `dir`, with its contents.
fn files_under(dir: &Path) -> Vec<(String, Vec<u8>)> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            found.extend(files_under(&path));
        } else {
            found.push((path.display().to_string(), std::fs::read(&path).unwrap()));
        }
    }
    found
}

#[test]
fn it_reads_the_profile_at_start_and_once_each_heartbeat_interval() {
    let laptop = Laptop::linked();
    let api = FakeWarden::default();
    let held = HeldTarget::default();
    let clock = FakeClock {
        warden: &api,
        sleeps: Cell::new(3),
    };
    let mut log = laptop.log.clone();
    let mut round = laptop.round(&api, &held, None);
    let stopped: std::thread::Result<()> =
        catch_unwind(AssertUnwindSafe(|| round.run_forever(&clock, &mut log)));

    assert!(stopped.is_err(), "run_forever returned");
    let expected: Vec<Read> = [0, HB, 2 * HB, 3 * HB]
        .into_iter()
        .map(|at| Read {
            at,
            warden: WARDEN.to_owned(),
            path: PROFILE_PATH.to_owned(),
            token: TOKEN.to_owned(),
        })
        .collect();
    assert_eq!(api.reads(), expected);
    assert_no_secret(&laptop.said());
}

#[test]
fn a_target_then_a_null_one_turns_the_relay_from_forwarding_to_refusing() {
    let laptop = Laptop::linked();
    let api = FakeWarden::answering(vec![with_target(), profile(None)]);
    let held = HeldTarget::default();
    let langfuse = Stub::start(vec![answer(200, ACCEPTED.to_owned())]);
    let relay = start_relay(&held, &langfuse, test_waits());
    let mut round = laptop.round(&api, &held, None);
    let mut log = laptop.log.clone();
    let body = traces(None, None).to_string();

    assert_eq!(round.round(&mut log), HEARTBEAT_INTERVAL);
    let forwarded = post_traces(relay.address, &body);
    assert_eq!(
        (forwarded.status, forwarded.body.as_str()),
        (200, "{}"),
        "{forwarded:?}"
    );
    assert_eq!(langfuse.asked().len(), 1);

    round.round(&mut log);
    let refused = post_traces(relay.address, &body);
    assert_eq!(
        (refused.status, refused.body.as_str()),
        (403, NO_TARGET),
        "{refused:?}"
    );
    assert_eq!(
        langfuse.asked().len(),
        1,
        "the stub received a POST with no target held"
    );

    let said = laptop.said();
    assert!(
        said.contains(
            "guard-local: now holding a Langfuse target for https://langfuse.example.test\n"
        ),
        "{said}"
    );
    assert!(
        said.contains("guard-local: no Langfuse target: Warden's profile answer holds none"),
        "{said}"
    );
    for text in [said, relay.log.text(), forwarded.text, refused.text] {
        assert_no_secret(&text);
    }
}

#[test]
fn each_answer_that_doesnt_confirm_the_target_drops_it_at_that_round() {
    // (row, what happens before the second round, its answer, what the log says)
    type Change = fn(&Laptop);
    let nothing: Change = |_| {};
    let rows: [(&str, Change, Result<Reply, RequestError>, &str); 10] = [
        (
            "a 401",
            nothing,
            refusal(401, "unauthorized", "Device token revoked"),
            "answered 401 Unauthorized: Device token revoked",
        ),
        (
            "a 403 no_laptop_profile",
            nothing,
            refusal(403, "no_laptop_profile", "No Laptop profile"),
            "answered 403 Forbidden: No Laptop profile",
        ),
        (
            "an unreadable 200 body",
            nothing,
            reply(200, r#"{"allowed_orgs":"sk-lf-leaked"}"#),
            "answered 200 OK with a body Guard Local doesn't read",
        ),
        (
            "a 500",
            nothing,
            reply(500, "oops"),
            "answered 500 Internal Server Error",
        ),
        (
            "a 503",
            nothing,
            refusal(503, "unavailable", "Down"),
            "answered 503 Service Unavailable: Down",
        ),
        (
            "a 429",
            nothing,
            refusal(429, "rate_limited", "Too many requests"),
            "answered 429 Too Many Requests",
        ),
        (
            "a network error",
            nothing,
            Err(RequestError::NoAnswer(format!(
                "no answer from {WARDEN}{PROFILE_PATH}: connection refused"
            ))),
            "connection refused",
        ),
        (
            "no device.json",
            |laptop| std::fs::remove_file(laptop.machine.paths.device_file()).unwrap(),
            with_target(),
            "this laptop isn't linked",
        ),
        (
            "an unreadable device.json",
            |laptop| std::fs::write(laptop.machine.paths.device_file(), "{").unwrap(),
            with_target(),
            "no Langfuse target: ",
        ),
        (
            "no token in the keyring",
            |laptop| laptop.keyring.delete(&warden()).unwrap(),
            with_target(),
            "no Device token in the keyring",
        ),
    ];
    for (row, change, second, line) in rows {
        let laptop = Laptop::linked();
        let api = FakeWarden::answering(vec![with_target(), second]);
        let held = HeldTarget::default();
        let langfuse = Stub::start(vec![answer(200, ACCEPTED.to_owned())]);
        let relay = start_relay(&held, &langfuse, test_waits());
        let mut round = laptop.round(&api, &held, None);
        let mut log = laptop.log.clone();
        let body = traces(None, None).to_string();

        round.round(&mut log);
        assert_eq!(post_traces(relay.address, &body).status, 200, "{row}");
        change(&laptop);
        round.round(&mut log);
        let refused = post_traces(relay.address, &body);
        assert_eq!(
            (refused.status, refused.body.as_str()),
            (403, NO_TARGET),
            "{row}"
        );
        assert_eq!(
            langfuse.asked().len(),
            1,
            "{row}: the stub received a POST with no target held"
        );
        assert!(held.get().is_none(), "{row}");

        let said = laptop.said();
        assert!(said.contains(line), "{row}: {said}");
        assert_eq!(
            said.matches("no Langfuse target: ").count(),
            1,
            "{row}: {said}"
        );
        assert_no_secret(&said);
        assert_no_secret(&refused.text);
    }
}

#[test]
fn only_a_definite_no_takes_the_target_out_of_the_trace_wiring() {
    // A definite no (Warden's null, a refusal, no link, no token) takes Guard Local's trace variables out; no answer
    // leaves them, while the relay, holding no target, sends nothing.
    type Change = fn(&Laptop);
    let nothing: Change = |_| {};
    let rows: [(&str, Change, Result<Reply, RequestError>, bool); 11] = [
        ("a 200 holding none", nothing, profile(None), false),
        (
            "a 401",
            nothing,
            refusal(401, "unauthorized", "Device token revoked"),
            false,
        ),
        (
            "a 403",
            nothing,
            refusal(403, "no_laptop_profile", "No Laptop profile"),
            false,
        ),
        (
            "no device.json",
            |laptop| std::fs::remove_file(laptop.machine.paths.device_file()).unwrap(),
            with_target(),
            false,
        ),
        (
            "no token in the keyring",
            |laptop| laptop.keyring.delete(&warden()).unwrap(),
            with_target(),
            false,
        ),
        ("a 500", nothing, reply(500, "oops"), true),
        ("a 503", nothing, refusal(503, "unavailable", "Down"), true),
        (
            "a 429",
            nothing,
            refusal(429, "rate_limited", "Too many requests"),
            true,
        ),
        (
            "a network error",
            nothing,
            Err(RequestError::NoAnswer("connection refused".to_owned())),
            true,
        ),
        (
            "an unreadable 200 body",
            nothing,
            reply(200, r#"{"allowed_orgs":"x"}"#),
            true,
        ),
        (
            "an unreadable device.json",
            |laptop| std::fs::write(laptop.machine.paths.device_file(), "{").unwrap(),
            with_target(),
            true,
        ),
    ];
    for (row, change, second, target) in rows {
        let laptop = Laptop::linked();
        let api = FakeWarden::answering(vec![with_target(), second]);
        let held = HeldTarget::default();
        let mut round = laptop.round(&api, &held, None);
        let mut log = laptop.log.clone();
        assert_eq!(laptop.wiring.now(), Wiring::default(), "{row}");

        round.round(&mut log);
        assert!(laptop.wiring.now().target, "{row}");
        change(&laptop);
        round.round(&mut log);

        assert_eq!(
            laptop.wiring.now(),
            Wiring {
                target,
                relay_bound: false
            },
            "{row}"
        );
        assert!(
            held.get().is_none(),
            "{row}: the relay holds none either way"
        );
    }

    let laptop = Laptop {
        keyring: FakeKeyring::not_answering("no D-Bus session"),
        wiring: TraceWiring::of(Wiring {
            target: true,
            relay_bound: true,
        }),
        ..Laptop::linked()
    };
    let api = FakeWarden::answering(vec![profile(None)]);
    let mut log = laptop.log.clone();
    laptop
        .round(&api, &HeldTarget::default(), None)
        .round(&mut log);
    assert!(
        laptop.wiring.now().wired(),
        "a keyring that didn't answer is no answer"
    );
}

#[test]
fn a_keyring_that_doesnt_answer_holds_no_target() {
    let laptop = Laptop {
        keyring: FakeKeyring::not_answering("no D-Bus session"),
        ..Laptop::linked()
    };
    let api = FakeWarden::answering(vec![with_target()]);
    let held = HeldTarget::default();
    let mut log = laptop.log.clone();
    laptop.round(&api, &held, None).round(&mut log);
    assert!(held.get().is_none());
    assert!(api.reads().is_empty(), "read the profile with no token");
    assert!(
        laptop
            .said()
            .contains("no Langfuse target: the keyring didn't answer"),
        "{}",
        laptop.said()
    );
}

#[test]
fn a_locked_keyring_is_never_asked_to_unlock_and_holds_no_target() {
    // `load` would raise the unlock prompt, and the round would wait on it holding the last target.
    let laptop = Laptop {
        keyring: FakeKeyring {
            locked: true,
            ..FakeKeyring::new()
        },
        ..Laptop::linked()
    };
    laptop.keyring.save(&warden(), TOKEN).unwrap();
    let api = FakeWarden::answering(vec![with_target()]);
    let held = HeldTarget::default();
    let mut log = laptop.log.clone();
    laptop.round(&api, &held, None).round(&mut log);

    assert!(
        held.get().is_none(),
        "held a target read past a locked keyring"
    );
    assert_eq!(laptop.keyring.calls(), ["save", "load_without_prompt"]);
    assert!(api.reads().is_empty(), "read the profile with no token");
    assert!(
        laptop.said().contains(crate::token_store::LOCKED),
        "{}",
        laptop.said()
    );
}

#[test]
fn a_reason_is_logged_once_until_it_changes() {
    let laptop = Laptop::linked();
    let down = || reply(500, "oops");
    let api = FakeWarden::answering(vec![
        down(),
        down(),
        profile(None),
        with_target(),
        with_target(),
        down(),
    ]);
    let held = HeldTarget::default();
    let mut round = laptop.round(&api, &held, None);
    let mut log = laptop.log.clone();
    for _ in 0..6 {
        round.round(&mut log);
    }
    let lines: Vec<String> = laptop
        .said()
        .lines()
        .map(|line| line.trim_start_matches("guard-local: ").to_owned())
        .collect();
    assert_eq!(
        lines,
        [
            format!("no Langfuse target: GET {PROFILE_PATH} answered 500 Internal Server Error"),
            "no Langfuse target: Warden's profile answer holds none (the Device isn't a Company device, or its Laptop \
             profile has no Application key that opens)"
                .to_owned(),
            format!("now holding a Langfuse target for {HOST}"),
            format!("no Langfuse target: GET {PROFILE_PATH} answered 500 Internal Server Error"),
        ]
    );
}

#[test]
fn a_replaced_target_is_the_one_used_from_the_next_round_on() {
    const NEW_HOST: &str = "https://eu.langfuse.example.test";
    const NEW_BASIC: &str = "Basic cGstbGYtbmV3LXB1YmxpYzpzay1sZi1uZXctc2VjcmV0";
    let laptop = Laptop::linked();
    let replaced = || {
        profile(Some(device_target(
            NEW_HOST,
            "pk-lf-new-public",
            "sk-lf-new-secret",
        )))
    };
    let api = FakeWarden::answering(vec![with_target(), replaced(), replaced()]);
    let held = HeldTarget::default();
    let langfuse = Stub::start(vec![
        answer(200, ACCEPTED.to_owned()),
        answer(200, ACCEPTED.to_owned()),
    ]);
    let relay = start_relay(&held, &langfuse, test_waits());
    let mut round = laptop.round(&api, &held, None);
    let mut log = laptop.log.clone();
    let body = traces(None, None).to_string();

    round.round(&mut log);
    assert_eq!(post_traces(relay.address, &body).status, 200);
    round.round(&mut log);
    assert_eq!(post_traces(relay.address, &body).status, 200);
    round.round(&mut log);

    let keys: Vec<Option<String>> = langfuse
        .asked()
        .iter()
        .map(|asked| asked.header("authorization").map(str::to_owned))
        .collect();
    assert_eq!(keys, [Some(BASIC.to_owned()), Some(NEW_BASIC.to_owned())]);
    assert_eq!(
        held.get().map(|target| target.host().to_owned()),
        Some(NEW_HOST.to_owned())
    );
    let said = laptop.said();
    assert_eq!(
        said.matches("now holding a Langfuse target for ").count(),
        2,
        "{said}"
    );
    assert!(
        said.contains(&format!("now holding a Langfuse target for {NEW_HOST}\n")),
        "{said}"
    );
    assert_no_secret(&said);
}

#[test]
fn a_span_from_an_org_outside_the_allowed_orgs_is_forwarded_like_any_other() {
    let laptop = Laptop::linked();
    // The profile allows org A only.
    let api = FakeWarden::answering(vec![with_target()]);
    let held = HeldTarget::default();
    let langfuse = Stub::start(vec![answer(200, ACCEPTED.to_owned())]);
    let relay = start_relay(&held, &langfuse, test_waits());
    let mut log = laptop.log.clone();
    laptop.round(&api, &held, None).round(&mut log);

    let posted = traces(None, Some(json!([attribute("organization.id", ORG_B)])));
    let answered = post_traces(relay.address, &posted.to_string());

    assert_eq!(answered.status, 200, "{answered:?}");
    let tag = format!("anthropic-org:{ORG_B}");
    let expected = traces(
        None,
        Some(json!([
            attribute("organization.id", ORG_B),
            tags(&[tag.as_str()])
        ])),
    );
    assert_eq!(
        langfuse
            .asked()
            .iter()
            .map(|asked| asked.json())
            .collect::<Vec<_>>(),
        [expected]
    );
}

#[test]
fn with_its_port_held_the_relay_says_so_once_and_binds_it_on_a_later_round() {
    let laptop = Laptop::linked();
    let api = FakeWarden::answering(vec![with_target(), with_target(), with_target()]);
    let held = HeldTarget::default();
    let langfuse = Stub::start(vec![answer(200, ACCEPTED.to_owned())]);
    // A spare port, held by "another program": never RELAY_PORT itself, which a running service may hold.
    let other_program = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = other_program.local_addr().unwrap();
    let relay_log = SharedLog::default();
    let relay = RelayListen::new(
        address,
        relay_for(&held, &langfuse, test_waits(), &relay_log),
    );
    let mut round = laptop.round(&api, &held, Some(relay));
    let mut log = laptop.log.clone();

    round.round(&mut log);
    round.round(&mut log);
    let taken = format!(
        "guard-local: port {} is already in use by another program, so traces aren't relayed\n",
        address.port()
    );
    assert_eq!(
        laptop.said().matches(&taken).count(),
        1,
        "{}",
        laptop.said()
    );
    assert_eq!(
        api.reads().len(),
        2,
        "the rounds stopped while the port was held"
    );
    assert!(
        held.get().is_some(),
        "the target wasn't held while the port was"
    );

    drop(other_program);
    round.round(&mut log);
    assert!(
        laptop
            .said()
            .contains(&format!("guard-local: relaying traces on {address}\n")),
        "{}",
        laptop.said()
    );
    let answered = post_traces(address, &traces(None, None).to_string());
    assert_eq!(answered.status, 200, "{answered:?}");
    assert_eq!(langfuse.asked().len(), 1);
    assert_no_secret(&laptop.said());
    assert_no_secret(&relay_log.text());
}

#[test]
fn with_its_port_held_the_trace_variables_stay_out_until_a_later_round_binds_it() {
    use crate::model_path::{Change, apply_wired};
    use crate::safeagents::Health;
    let laptop = Laptop::linked();
    let api = FakeWarden::answering(vec![with_target(), with_target(), with_target()]);
    let held = HeldTarget::default();
    let langfuse = Stub::start(vec![answer(200, ACCEPTED.to_owned())]);
    let other_program = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = other_program.local_addr().unwrap();
    let relay_log = SharedLog::default();
    let relay = RelayListen::new(
        address,
        relay_for(&held, &langfuse, test_waits(), &relay_log),
    );
    let mut round = laptop.round(&api, &held, Some(relay));
    let mut log = laptop.log.clone();
    let paths = &laptop.machine.paths;
    let settings = || std::fs::read_to_string(paths.claude_settings()).unwrap_or_default();

    round.round(&mut log);
    assert_eq!(
        laptop.wiring.now(),
        Wiring {
            target: true,
            relay_bound: false
        }
    );
    let applied = apply_wired(paths, &Health::Running, laptop.wiring.now());
    assert_eq!(applied.traces, Change::None, "{applied:?}");
    assert!(!settings().contains("OTEL_"), "{}", settings());

    drop(other_program);
    round.round(&mut log);
    assert!(laptop.wiring.now().wired());
    let applied = apply_wired(paths, &Health::Running, laptop.wiring.now());
    assert_eq!(applied.traces, Change::Added, "{applied:?}");
    assert!(
        settings().contains(
            "\"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT\": \"http://127.0.0.1:8898/v1/traces\""
        ),
        "{}",
        settings()
    );
    assert_no_secret(&settings());
}

#[test]
fn the_relay_listens_on_loopback_at_its_own_port() {
    assert_eq!(relay_address(), "127.0.0.1:8898".parse().unwrap());
    assert_eq!(RELAY_PORT, 8898);
    assert_ne!(RELAY_PORT, 8787, "the owner's proxy");
    assert_ne!(RELAY_PORT, SAFEAGENTS_PORT);
}

#[test]
fn nothing_written_to_disk_holds_any_part_of_the_target() {
    let laptop = Laptop::linked();
    let api = FakeWarden::answering(vec![with_target()]);
    let held = HeldTarget::default();
    let mut log = laptop.log.clone();
    laptop.round(&api, &held, None).round(&mut log);
    assert!(held.get().is_some());

    let files = files_under(laptop.machine.dir.path());
    assert!(!files.is_empty());
    for (path, contents) in files {
        let text = String::from_utf8_lossy(&contents);
        for part in ["pk-lf-", "sk-lf-", "langfuse.example.test"] {
            assert!(!text.contains(part), "{part} in {path}");
        }
    }
}

#[test]
fn the_held_targets_debug_output_names_the_host_and_neither_key_half() {
    let target = target();
    for printed in [
        format!("{target:?}"),
        format!("{target:#?}"),
        format!("{:?}", Some(&target)),
    ] {
        assert!(printed.contains(HOST), "{printed}");
        assert_no_secret(&printed);
    }
}

#[test]
fn the_langfuse_host_is_the_targets_unless_the_test_variable_is_set() {
    assert_eq!(langfuse_host_from(HOST, None), HOST);
    assert_eq!(langfuse_host_from(HOST, Some(String::new())), HOST);
    let chosen = langfuse_host_from(HOST, Some("http://127.0.0.1:18082/".to_owned()));
    #[cfg(debug_assertions)]
    assert_eq!(chosen, "http://127.0.0.1:18082");
    #[cfg(not(debug_assertions))]
    assert_eq!(chosen, HOST);
}
