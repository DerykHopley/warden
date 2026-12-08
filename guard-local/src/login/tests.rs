use std::cell::{Cell, RefCell};
use std::num::NonZeroU64;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use super::*;
use crate::config::Config;
use crate::safeagents;
use crate::test_support::refusing_origin;
use crate::test_support::warden_stub::{Step, Stub, answer, retry_after};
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

/// An issue with no `link`, as a Warden from before #804 answers.
fn issued(device_id: &str, token: &str) -> String {
    issued_linking(device_id, token, None)
}

fn issued_linking(device_id: &str, token: &str, link: Option<DeviceLink>) -> String {
    serde_json::to_string(&DeviceTokenIssued {
        device_id: device_id.try_into().unwrap(),
        device_token: token.try_into().unwrap(),
        link,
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

fn pending() -> Step {
    answer(202, "{}".to_owned())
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
            uv: None,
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

/// Where the running binary is, as `main` reads it.
const BINARY: &str = "/opt/guard-local/bin/guard-local";

/// A request with these flags, as your own user, with no terminal, no `USER` and no `ANTHROPIC_BASE_URL`.
fn request<'a>(team: Option<&'a str>, kind: Option<&'a str>) -> Request<'a> {
    Request {
        team,
        kind,
        user_name: None,
        shell_base_url: None,
        claude_config_dir: None,
        shell_vars: Vec::new(),
        as_root: false,
        terminal: None,
        binary: Path::new(BINARY),
    }
}

fn login_with(
    sandbox: &Sandbox,
    request: Request,
    keyring: &FakeKeyring,
    clock: &dyn Clock,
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
fn assert_nothing_kept(sandbox: &Sandbox, keyring: &FakeKeyring, warden: &Origin) {
    assert_eq!(keyring.token(warden.as_str()), None);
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
        asked[0].json(),
        serde_json::json!({ "team": TEAM, "kind": "company" })
    );
    for poll in &asked[1..] {
        assert_eq!(poll.line, format!("POST {POLL_PATH}"));
        assert_eq!(
            poll.json(),
            serde_json::json!({ "device_code": DEVICE_CODE })
        );
    }
    assert_eq!(clock.waits(), [5, 5, 5]);

    assert_eq!(keyring.token(stub.url.as_str()), Some(TOKEN.to_owned()));
    let file = sandbox.paths.device_file();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&std::fs::read(&file).unwrap()).unwrap(),
        serde_json::json!({ "device_id": DEVICE_ID, "kind": "company", "team": TEAM, "shell_telemetry": [] })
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

/// One login for `TEAM` as a Company device, with `USER` as `user_name`, answered `link`.
fn login_linking(user_name: Option<&str>, link: Option<DeviceLink>) -> (Ran, Stub) {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(201, issued_linking(DEVICE_ID, TOKEN, link)),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_with(
        &sandbox,
        Request {
            user_name,
            ..request(Some(TEAM), Some("company"))
        },
        &keyring,
        &clock,
    );
    assert_eq!(ran.result, Ok(()), "{}{}", ran.out, ran.err);
    (ran, stub)
}

/// What the login printed after its "Linked:" line about the laptop user's link: everything up to its last line,
/// which says whether Claude Code's hook was added.
fn after_linked(out: &str) -> &str {
    let linked = "Linked: this laptop is a Company device in your Team.\n";
    let at = out.find(linked).expect("no Linked: line");
    let after = &out[at + linked.len()..];
    let last = after
        .trim_end_matches('\n')
        .rfind('\n')
        .map_or(0, |at| at + 1);
    &after[..last]
}

/// The login's last line: whether Claude Code's hook was added.
fn last_line(out: &str) -> &str {
    out.lines().last().unwrap_or_default()
}

/// Guard Local's hook as an earlier login added it, from `binary`.
fn our_hook(binary: &str) -> serde_json::Value {
    serde_json::json!({ "type": "command", "command": format!("'{binary}' hook"), "timeout": 5 })
}

/// Another tool's PostToolUse hook, which a login must keep.
fn other_tool() -> serde_json::Value {
    serde_json::json!({ "matcher": "Bash", "hooks": [{ "type": "command", "command": "/usr/bin/audit-bash" }] })
}

/// A login for `TEAM` as a Company device, with `USER` as `user_name`, whose start gets `steps` before the code
/// starts; Claude Code's settings hold `settings` before it, when there are some.
fn login_wiring(
    first: Vec<Step>,
    settings: Option<&str>,
    user_name: Option<&str>,
) -> (Ran, Sandbox) {
    let (ran, sandbox, ()) = login_wiring_with(first, settings, user_name, BINARY, |_| ());
    (ran, sandbox)
}

/// `login_wiring`, running from `binary`, with `before` run on the root just before the login; returns what `before`
/// did, so a lock it took is held through the login.
fn login_wiring_with<T>(
    first: Vec<Step>,
    settings: Option<&str>,
    user_name: Option<&str>,
    binary: &str,
    before: impl FnOnce(&Paths) -> T,
) -> (Ran, Sandbox, T) {
    let mut steps = first;
    steps.push(answer(201, started(600, 5)));
    steps.push(answer(
        201,
        issued_linking(DEVICE_ID, TOKEN, Some(DeviceLink::Verified)),
    ));
    let stub = Stub::start(steps);
    let sandbox = installed(&stub.url);
    if let Some(settings) = settings {
        std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
        std::fs::write(sandbox.paths.claude_settings(), settings).unwrap();
    }
    let held = before(&sandbox.paths);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_with(
        &sandbox,
        Request {
            user_name,
            binary: Path::new(binary),
            ..request(Some(TEAM), Some("company"))
        },
        &keyring,
        &clock,
    );
    assert_eq!(ran.result, Ok(()), "{}{}", ran.out, ran.err);
    assert!(sandbox.paths.device_file().exists(), "not linked");
    (ran, sandbox, held)
}

fn settings_of(sandbox: &Sandbox) -> serde_json::Value {
    serde_json::from_str(&std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap())
        .unwrap()
}

#[test]
fn linking_with_a_laptop_user_adds_guard_locals_hook_keeping_the_rest_of_the_settings() {
    let before = serde_json::json!({
        "permissions": { "allow": ["Bash(ls:*)"] },
        "hooks": { "PostToolUse": [other_tool()] }
    });
    let (ran, sandbox) = login_wiring(Vec::new(), Some(&before.to_string()), Some("ada"));

    let settings = settings_of(&sandbox);
    assert_eq!(settings["permissions"], before["permissions"]);
    for (event, matcher) in crate::claude_settings::EVENTS {
        let groups = settings["hooks"][event].as_array().unwrap();
        let ours = groups.last().unwrap();
        assert_eq!(
            ours["hooks"],
            serde_json::json!([our_hook(BINARY)]),
            "{event}"
        );
        assert_eq!(
            ours.get("matcher").and_then(|m| m.as_str()),
            matcher,
            "{event}"
        );
    }
    assert_eq!(settings["hooks"]["PostToolUse"][0], other_tool());
    assert_eq!(
        last_line(&ran.out),
        format!(
            "Claude Code's events now go to Warden through Guard Local (in {}).",
            sandbox.paths.claude_settings().display()
        )
    );
    assert_eq!(
        after_linked(&ran.out),
        "Your sessions from laptop user ada are linked to you.\n"
    );
}

#[test]
fn a_settings_file_that_is_not_a_json_object_is_left_as_it_is_and_the_laptop_still_links() {
    for text in ["{ \"model\": ", "[\"hooks\"]"] {
        let (ran, sandbox) = login_wiring(Vec::new(), Some(text), Some("ada"));

        assert_eq!(
            std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
            text
        );
        assert!(
            ran.out
                .contains("Linked: this laptop is a Company device in your Team."),
            "{}",
            ran.out
        );
        let line = last_line(&ran.out);
        assert!(
            line.contains(&sandbox.paths.claude_settings().display().to_string()),
            "{text}: {line}"
        );
        assert!(line.contains("hook wasn't added"), "{text}: {line}");
        assert!(
            line.contains("then run `guard-local login` again"),
            "{text}: {line}"
        );
    }
}

#[test]
fn an_empty_settings_file_gets_guard_locals_hook_and_the_laptop_links() {
    // #921: an empty file (`touch`) is no settings to Claude Code, not a file to fix.
    let (ran, sandbox) = login_wiring(Vec::new(), Some(""), Some("ada"));

    assert!(
        ran.out
            .contains("Linked: this laptop is a Company device in your Team."),
        "{}",
        ran.out
    );
    assert_eq!(
        last_line(&ran.out),
        format!(
            "Claude Code's events now go to Warden through Guard Local (in {}).",
            sandbox.paths.claude_settings().display()
        )
    );
    assert!(!ran.out.contains("Fix the file"), "{}", ran.out);
    assert_eq!(
        settings_of(&sandbox)["hooks"]["SessionStart"][0]["hooks"],
        serde_json::json!([our_hook(BINARY)])
    );
}

#[test]
fn with_no_laptop_user_no_hook_is_added_and_an_earlier_logins_is_taken_out() {
    // An earlier login's hook, from another path, beside another tool's.
    let before = serde_json::json!({
        "hooks": {
            "SessionStart": [{ "hooks": [our_hook("/old/place/guard-local")] }],
            "PostToolUse": [other_tool(), { "matcher": "*", "hooks": [our_hook("/old/place/guard-local")] }]
        }
    })
    .to_string();
    // USER unset or empty, and USER set but refused by a Warden from before #804, so the start went without it.
    for (case, first, user_name) in [
        ("USER unset", Vec::new(), None),
        ("USER empty", Vec::new(), Some("")),
        (
            "refused",
            vec![answer(400, unknown_user_name())],
            Some("ada"),
        ),
    ] {
        let (ran, sandbox) = login_wiring(first, Some(&before), user_name);

        assert_eq!(
            settings_of(&sandbox),
            serde_json::json!({ "hooks": { "PostToolUse": [other_tool()] } }),
            "{case}"
        );
        let line = last_line(&ran.out);
        assert!(
            line.starts_with("Claude Code's events aren't sent through Guard Local"),
            "{case}: {line}"
        );
        assert!(
            line.contains("doesn't know this laptop's user name"),
            "{case}: {line}"
        );
        assert!(
            line.contains("set USER and run `guard-local login` again"),
            "{case}: {line}"
        );
    }
}

#[test]
fn with_no_laptop_user_it_says_what_taking_out_an_earlier_logins_hook_did() {
    let earlier =
        serde_json::json!({ "hooks": { "SessionEnd": [{ "hooks": [our_hook(BINARY)] }] } })
            .to_string();
    for (settings, said) in [
        (
            earlier.as_str(),
            "Removed Guard Local's hook from Claude Code's settings (",
        ),
        (
            "{ \"hooks\": ",
            "Left Claude Code's settings as they are, so a hook of Guard Local's may still be there: ",
        ),
    ] {
        let (ran, _sandbox) = login_wiring(Vec::new(), Some(settings), None);

        let lines: Vec<&str> = ran.out.lines().collect();
        let [.., removal, why] = lines[..] else {
            panic!("{}", ran.out)
        };
        assert!(removal.starts_with(said), "{settings}: {}", ran.out);
        assert!(
            why.starts_with("Claude Code's events aren't sent through Guard Local"),
            "{settings}: {}",
            ran.out
        );
    }
}

#[test]
fn a_binary_not_named_guard_local_adds_no_hook_says_why_and_still_links() {
    let before = r#"{"model":"opus"}"#;
    let binary = "/opt/guard-local/bin/guard-local-0.2.0";
    let (ran, sandbox, ()) =
        login_wiring_with(Vec::new(), Some(before), Some("ada"), binary, |_| ());

    assert_eq!(
        std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
        before
    );
    let line = last_line(&ran.out);
    assert!(line.contains("hook wasn't added"), "{line}");
    assert!(line.contains(binary), "{line}");
    assert!(!line.contains("Fix the file"), "{line}");
}

#[test]
fn a_login_while_another_run_holds_the_lock_leaves_claude_codes_settings_alone() {
    // An uninstall taking the hook out while this login adds it: one of them would lose the other's change. The
    // holder may be an install, an uninstall or another login, and the lock can't say which (#921).
    let before = r#"{"model":"opus"}"#;
    let (ran, sandbox, held) =
        login_wiring_with(Vec::new(), Some(before), Some("ada"), BINARY, |paths| {
            crate::lock::InstallLock::take(paths).unwrap()
        });

    assert_eq!(
        std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
        before
    );
    let line = last_line(&ran.out);
    assert!(line.contains("hook wasn't added"), "{line}");
    assert!(
        line.contains("another Guard Local install, uninstall or login is running"),
        "{line}"
    );
    assert!(!line.contains("install or uninstall is running"), "{line}");
    assert!(line.contains("run `guard-local login` again"), "{line}");
    drop(held);
}

#[test]
fn a_login_waits_out_a_moments_hold_of_the_lock_and_adds_its_hook() {
    // #925 review: the service holds the lock for a moment while it writes Claude Code's base URL; a login that
    // links at that moment still adds its hook rather than refusing.
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::at(dir.path().to_path_buf()).unwrap();
    let held = crate::lock::InstallLock::take(&paths).unwrap();
    let letting_go = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(200));
        drop(held);
    });

    let folder = paths.default_claude_folder();
    let lock = hook_lock(&paths);
    let another_run = matches!(lock, Err(crate::lock::LockError::AnotherRun));
    let lines = wire_hook(&folder, another_run, true, Path::new(BINARY));

    letting_go.join().unwrap();
    assert!(lock.is_ok());
    assert_eq!(
        lines,
        [format!(
            "Claude Code's events now go to Warden through Guard Local (in {}).",
            paths.claude_settings().display()
        )]
    );
}

#[test]
fn the_start_sends_user_as_user_name_when_it_is_set() {
    let (_, stub) = login_linking(Some("ada"), Some(DeviceLink::Verified));
    assert_eq!(
        stub.asked()[0].json(),
        serde_json::json!({ "team": TEAM, "kind": "company", "user_name": "ada" })
    );
}

#[test]
fn the_start_sends_no_user_name_when_user_is_unset_or_empty() {
    for user_name in [None, Some("")] {
        let (_, stub) = login_linking(user_name, Some(DeviceLink::None));
        assert_eq!(
            stub.asked()[0].json(),
            serde_json::json!({ "team": TEAM, "kind": "company" }),
            "USER {user_name:?}"
        );
    }
}

#[test]
fn a_verified_link_says_the_laptop_users_sessions_are_linked() {
    let (ran, _) = login_linking(Some("ada"), Some(DeviceLink::Verified));
    assert_eq!(
        after_linked(&ran.out),
        "Your sessions from laptop user ada are linked to you.\n"
    );
}

#[test]
fn a_pending_claim_says_someone_else_holds_the_laptop_user_and_an_admin_can_confirm() {
    let (ran, _) = login_linking(Some("ada"), Some(DeviceLink::Pending));
    assert_eq!(
        after_linked(&ran.out),
        "Someone else in your Team has already linked laptop user ada, so your sessions aren't linked to you \
         yet. An Admin can confirm it's yours on People.\n"
    );
}

#[test]
fn no_link_with_user_set_says_the_sessions_are_not_linked_by_laptop_user_name() {
    let (ran, _) = login_linking(Some("ada"), Some(DeviceLink::None));
    assert_eq!(
        after_linked(&ran.out),
        "Your sessions aren't linked to you by laptop user name (no USER was set, or this Warden doesn't link \
         them).\n"
    );
}

#[test]
fn no_link_with_user_unset_or_empty_starts_with_user_is_not_set() {
    for user_name in [None, Some("")] {
        let (ran, _) = login_linking(user_name, Some(DeviceLink::None));
        let after = after_linked(&ran.out);
        assert!(after.starts_with("USER isn't set, so "), "{after}");
        assert!(
            after.contains("your sessions aren't linked to you by laptop user name"),
            "{after}"
        );
        assert_eq!(after.lines().count(), 1, "{after}");
    }
}

#[test]
fn an_answer_with_no_link_from_an_older_warden_prints_nothing_more() {
    let (ran, _) = login_linking(Some("ada"), None);
    assert_eq!(after_linked(&ran.out), "");
}

#[test]
fn a_link_this_build_does_not_know_keeps_the_token_and_prints_nothing_more() {
    // A newer Warden's fourth kind of link, after it has made the Device: the token is still this laptop's.
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(
            201,
            serde_json::json!({ "device_id": DEVICE_ID, "device_token": TOKEN, "link": "someday" })
                .to_string(),
        ),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_with(
        &sandbox,
        Request {
            user_name: Some("ada"),
            ..request(Some(TEAM), Some("company"))
        },
        &keyring,
        &clock,
    );
    assert_eq!(ran.result, Ok(()), "{}{}", ran.out, ran.err);
    assert_eq!(keyring.token(stub.url.as_str()), Some(TOKEN.to_owned()));
    assert!(sandbox.paths.device_file().exists());
    assert_eq!(after_linked(&ran.out), "");
}

/// What a Warden from before #804 answers a start with `user_name`: its start body is a strict object.
fn unknown_user_name() -> String {
    serde_json::to_string(&DeviceApiError {
        code: None,
        error: "body: Unrecognized key: \"user_name\"".try_into().unwrap(),
    })
    .unwrap()
}

#[test]
fn a_warden_that_refuses_user_name_is_asked_again_without_it_once() {
    let stub = Stub::start(vec![
        answer(400, unknown_user_name()),
        answer(201, started(600, 5)),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_with(
        &sandbox,
        Request {
            user_name: Some("ada"),
            ..request(Some(TEAM), Some("company"))
        },
        &keyring,
        &clock,
    );
    assert_eq!(ran.result, Ok(()), "{}{}", ran.out, ran.err);
    let asked = stub.asked();
    assert_eq!(asked.len(), 3);
    assert_eq!(
        asked[0].json(),
        serde_json::json!({ "team": TEAM, "kind": "company", "user_name": "ada" })
    );
    assert_eq!(asked[1].line, format!("POST {START_PATH}"));
    assert_eq!(
        asked[1].json(),
        serde_json::json!({ "team": TEAM, "kind": "company" })
    );
    assert_eq!(keyring.token(stub.url.as_str()), Some(TOKEN.to_owned()));
    assert_eq!(after_linked(&ran.out), "");
}

#[test]
fn a_second_refusal_of_the_start_is_said_and_not_asked_a_third_time() {
    // The first refusal names `user_name`, or `replaces_device_id` (#875) when the laptop was linked in the Team.
    let linked = linked_json(EARLIER_DEVICE, TEAM);
    for (first, device_file) in [
        (unknown_user_name(), None),
        (unknown_fields(false), Some(linked.as_str())),
    ] {
        let stub = Stub::start(vec![
            answer(400, first),
            answer(400, refusal("bad_request", "team: too long")),
        ]);
        let sandbox = installed(&stub.url);
        if let Some(contents) = device_file {
            write_device_file(&sandbox, contents);
        }
        let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
        let ran = login_with(
            &sandbox,
            Request {
                user_name: Some("ada"),
                ..request(Some(TEAM), Some("company"))
            },
            &keyring,
            &clock,
        );
        let failure = ran.result.unwrap_err();
        assert!(
            failure.message.contains("team: too long"),
            "{device_file:?}: {failure}"
        );
        assert_eq!(stub.asked().len(), 2, "{device_file:?}");
        assert_eq!(keyring.token(stub.url.as_str()), None, "{device_file:?}");
        assert_eq!(
            std::fs::read_to_string(sandbox.paths.device_file()).ok(),
            device_file.map(str::to_owned),
            "device.json as it was"
        );
    }
}

#[test]
fn a_refusal_naming_user_name_with_none_sent_is_not_asked_again() {
    let failure = start_refused(answer(400, unknown_user_name()));
    assert!(failure.message.contains("user_name"), "{failure}");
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
    assert_eq!(stub.asked()[0].json()["kind"], "personal");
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
    assert_eq!(keyring.entries.lock().unwrap().len(), 1);
    assert_eq!(
        LinkedDevice::load(&sandbox.paths).unwrap(),
        Some(LinkedDevice {
            device_id: "dev_second".to_owned(),
            kind: DeviceKind::Personal,
            team: TEAM.to_owned(),
            shell_base_url: None,
            claude_config_dir: None,
            shell_telemetry: Some(Vec::new()),
        })
    );
}

/// A shell's `ANTHROPIC_BASE_URL` of `value`, as `login` reads it.
fn shell(value: &str) -> Option<&OsStr> {
    Some(OsStr::new(value))
}

/// A login for `TEAM` as a Company device from a shell whose `ANTHROPIC_BASE_URL` is `shell_base_url`, and the
/// `device.json` it wrote.
fn login_from_shell(shell_base_url: Option<&OsStr>) -> (Ran, Option<LinkedDevice>, String) {
    login_from_shell_with_settings(shell_base_url, None)
}

/// `login_from_shell`, on a laptop whose Claude Code user settings hold `settings`.
fn login_from_shell_with_settings(
    shell_base_url: Option<&OsStr>,
    settings: Option<&str>,
) -> (Ran, Option<LinkedDevice>, String) {
    let (_sandbox, ran, device, text) = login_from_shell_keeping_sandbox(shell_base_url, settings);
    (ran, device, text)
}

/// `login_from_shell_with_settings`, giving back the laptop it ran on as well.
fn login_from_shell_keeping_sandbox(
    shell_base_url: Option<&OsStr>,
    settings: Option<&str>,
) -> (Sandbox, Ran, Option<LinkedDevice>, String) {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    if let Some(settings) = settings {
        std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
        std::fs::write(sandbox.paths.claude_settings(), settings).unwrap();
    }
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_with(
        &sandbox,
        Request {
            shell_base_url,
            ..request(Some(TEAM), Some("company"))
        },
        &keyring,
        &clock,
    );
    assert_eq!(ran.result, Ok(()), "{}{}", ran.out, ran.err);
    let text = std::fs::read_to_string(sandbox.paths.device_file()).unwrap();
    let device = LinkedDevice::load(&sandbox.paths).unwrap();
    (sandbox, ran, device, text)
}

#[test]
fn a_shell_base_url_is_kept_as_its_origin_alone_and_login_says_model_calls_wont_go_through_safeagents()
 {
    let (ran, device, text) = login_from_shell(shell(
        "https://dev:hunter2@proxy.example:8443/v1/anthropic?key=abc",
    ));

    assert_eq!(
        device.unwrap().shell_base_url.as_deref(),
        Some("https://proxy.example:8443")
    );
    for secret in ["hunter2", "dev:", "/v1", "key=abc"] {
        assert!(!text.contains(secret), "device.json holds {secret}: {text}");
        assert!(!ran.out.contains(secret), "stdout holds {secret}");
    }
    assert!(
        ran.out.contains(
            "\nClaude Code's model calls won't go through SafeAgents: ANTHROPIC_BASE_URL is set in your shell \
             (https://proxy.example:8443). Unset it and run guard-local login again to put SafeAgents in the path.\n"
        ),
        "{}",
        ran.out
    );
}

#[test]
fn a_shell_base_url_that_is_not_a_url_is_kept_as_set_not_a_url() {
    let (ran, device, _) = login_from_shell(shell("proxy.example:secret"));

    assert_eq!(
        device.unwrap().shell_base_url.as_deref(),
        Some("set (not a URL)")
    );
    assert!(!ran.out.contains("secret"), "{}", ran.out);
    assert!(
        ran.out
            .contains("ANTHROPIC_BASE_URL is set in your shell (not a URL)."),
        "{}",
        ran.out
    );
    assert!(!ran.out.contains("(set (not a URL))"), "{}", ran.out);
}

#[test]
fn a_shell_base_url_that_is_not_valid_utf8_is_kept_as_set_not_a_url() {
    // #964: set, so it keeps Guard Local out, as `junk` does; not read as unset.
    use std::os::unix::ffi::OsStrExt;
    let (ran, device, _) = login_from_shell(Some(OsStr::from_bytes(b"\xff")));

    assert_eq!(
        device.unwrap().shell_base_url.as_deref(),
        Some("set (not a URL)")
    );
    assert!(
        ran.out.contains(
            "\nClaude Code's model calls won't go through SafeAgents: ANTHROPIC_BASE_URL is set in your shell \
             (not a URL). Unset it and run guard-local login again to put SafeAgents in the path.\n"
        ),
        "{}",
        ran.out
    );
}

#[test]
fn no_shell_base_url_an_empty_one_or_guard_locals_own_is_kept_as_none_and_login_says_nothing_of_it()
{
    for shell_base_url in [None, shell(""), shell("http://127.0.0.1:8899")] {
        let (ran, device, _) = login_from_shell(shell_base_url);

        assert_eq!(device.unwrap().shell_base_url, None, "{shell_base_url:?}");
        assert!(
            !ran.out.contains("ANTHROPIC_BASE_URL"),
            "{shell_base_url:?}: {}",
            ran.out
        );
    }
}

/// The developer's own proxy, set in the shell and in user settings alike (#950).
const THEIR_PROXY: &str = "http://127.0.0.1:8787";

/// User settings whose `env` holds only `THEIR_PROXY` as the base URL.
fn settings_with_their_proxy() -> String {
    format!("{{\"env\":{{\"ANTHROPIC_BASE_URL\":\"{THEIR_PROXY}\"}}}}")
}

#[test]
fn a_shell_base_url_equal_to_the_one_in_user_settings_is_kept_as_the_shells_and_login_says_so() {
    // #950: a proxy the developer set in both places is theirs, a login inside a Claude Code session included.
    let (ran, device, _) =
        login_from_shell_with_settings(shell(THEIR_PROXY), Some(&settings_with_their_proxy()));

    assert_eq!(device.unwrap().shell_base_url.as_deref(), Some(THEIR_PROXY));
    assert!(
        ran.out.contains(
            "Claude Code's model calls won't go through SafeAgents: ANTHROPIC_BASE_URL is set in your shell \
             (http://127.0.0.1:8787). Unset it and run guard-local login again to put SafeAgents in the path."
        ),
        "{}",
        ran.out
    );
}

#[test]
fn a_shell_base_url_kept_at_login_keeps_guard_local_out_after_settings_lose_theirs() {
    // #950, the verifier's steps on #925: the entry taken out of user settings, the shell's still counts.
    let (sandbox, _, _, _) =
        login_from_shell_keeping_sandbox(shell(THEIR_PROXY), Some(&settings_with_their_proxy()));
    std::fs::write(sandbox.paths.claude_settings(), "{}").unwrap();

    let applied = model_path::apply(&sandbox.paths, &safeagents::Health::Running);

    let in_shell = model_path::Reason::InShell {
        origin: THEIR_PROXY.to_owned(),
    };
    assert_eq!(
        applied,
        model_path::Applied {
            decision: model_path::Decision::NotThrough(in_shell),
            change: model_path::Change::None,
            traces: model_path::Change::None,
            not_sent: Some(model_path::TraceReason::NotThrough),
            file: Some(sandbox.paths.claude_settings()),
        }
    );
    assert_eq!(
        claude_settings::base_url(&sandbox.paths.default_claude_folder()),
        Ok(None)
    );
    safeagents::write_health(
        &safeagents::Layout::new(&sandbox.paths),
        &safeagents::Health::Running,
    )
    .unwrap();
    assert_eq!(
        model_path::status_line(&sandbox.paths, true),
        "not through SafeAgents: ANTHROPIC_BASE_URL is set in your shell (http://127.0.0.1:8787), so Guard \
         Local stays out of the way"
    );
}

/// A shell environment of these variables.
fn shell_vars(vars: &[(&str, &str)]) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
    vars.iter()
        .map(|(name, value)| (name.into(), value.into()))
        .collect()
}

/// A login for `TEAM` as a device of `kind`, from a shell holding `vars`, and the `device.json` it wrote, as text and
/// loaded.
fn login_from_shell_vars(
    kind: &str,
    vars: Vec<(std::ffi::OsString, std::ffi::OsString)>,
) -> (Ran, String, LinkedDevice) {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    let ran = login_with(
        &sandbox,
        Request {
            shell_vars: vars,
            ..request(Some(TEAM), Some(kind))
        },
        &FakeKeyring::new(),
        &TestClock::default(),
    );
    assert_eq!(ran.result, Ok(()), "{}{}", ran.out, ran.err);
    let text = std::fs::read_to_string(sandbox.paths.device_file()).unwrap();
    let device = LinkedDevice::load(&sandbox.paths).unwrap().unwrap();
    (ran, text, device)
}

#[test]
fn login_keeps_the_names_of_the_shells_telemetry_never_their_values_and_a_company_login_says_so() {
    let (ran, text, device) = login_from_shell_vars(
        "company",
        shell_vars(&[
            ("PATH", "/usr/bin"),
            ("OTEL_TRACES_EXPORTER", "otlp"),
            ("OTEL_EXPORTER_OTLP_HEADERS", "Authorization=secret-value"),
            ("CLAUDE_CODE_ENABLE_TELEMETRY", "1"),
            ("OTEL_LOGS_EXPORTER", ""),
            ("HOME", "/home/ada"),
        ]),
    );

    assert_eq!(
        device.shell_telemetry,
        Some(vec![
            "CLAUDE_CODE_ENABLE_TELEMETRY".to_owned(),
            "OTEL_EXPORTER_OTLP_HEADERS".to_owned(),
            "OTEL_TRACES_EXPORTER".to_owned(),
        ])
    );
    for value in ["secret-value", "Authorization", "otlp", "/usr/bin", "PATH"] {
        assert!(!text.contains(value), "device.json holds {value}: {text}");
        assert!(
            !ran.out.contains(value),
            "stdout holds {value}: {}",
            ran.out
        );
    }
    assert!(
        ran.out.contains(
            "\nClaude Code's traces won't go to your company's Langfuse: CLAUDE_CODE_ENABLE_TELEMETRY, \
             OTEL_EXPORTER_OTLP_HEADERS, OTEL_TRACES_EXPORTER set in your shell. Unset them and run guard-local \
             login again.\n"
        ),
        "{}",
        ran.out
    );
}

#[test]
fn a_shell_holding_only_guard_locals_own_trace_values_keeps_an_empty_list_and_says_nothing_of_traces()
 {
    // A login run inside a Claude Code session inherits settings' `env`: Guard Local's own values aren't the developer's.
    let own: Vec<(String, String)> = claude_settings::trace_variables()
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value))
        .collect();
    let own: Vec<(&str, &str)> = own
        .iter()
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .collect();
    for kind in ["company", "personal"] {
        let (ran, _, device) = login_from_shell_vars(kind, shell_vars(&own));

        assert_eq!(device.shell_telemetry, Some(Vec::new()), "{kind}");
        assert!(!ran.out.contains("traces"), "{kind}: {}", ran.out);
    }
}

#[test]
fn a_personal_login_says_nothing_of_traces_whatever_its_shell_sets() {
    let (ran, _, device) =
        login_from_shell_vars("personal", shell_vars(&[("OTEL_TRACES_EXPORTER", "otlp")]));

    assert_eq!(
        device.shell_telemetry,
        Some(vec!["OTEL_TRACES_EXPORTER".to_owned()])
    );
    assert!(!ran.out.contains("traces"), "{}", ran.out);
    assert!(!ran.out.contains("Langfuse"), "{}", ran.out);
}

/// A stub Warden answering `logins` logins in a row, each linking the laptop user.
fn stub_for_logins(logins: usize) -> Stub {
    let mut steps = Vec::new();
    for _ in 0..logins {
        steps.push(answer(201, started(600, 5)));
        steps.push(answer(
            201,
            issued_linking(DEVICE_ID, TOKEN, Some(DeviceLink::Verified)),
        ));
    }
    Stub::start(steps)
}

/// A login for `TEAM` as a Company device with `USER` ada, from a shell whose `CLAUDE_CONFIG_DIR` is `dir`.
fn login_routing(sandbox: &Sandbox, keyring: &FakeKeyring, dir: Option<&OsStr>) -> Ran {
    let ran = login_with(
        sandbox,
        Request {
            user_name: Some("ada"),
            claude_config_dir: dir,
            ..request(Some(TEAM), Some("company"))
        },
        keyring,
        &TestClock::default(),
    );
    assert_eq!(ran.result, Ok(()), "{}{}", ran.out, ran.err);
    ran
}

fn json_at(file: &Path) -> serde_json::Value {
    serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
}

/// Whether `settings` hold Guard Local's hook, as a login from `BINARY` adds it.
fn has_our_hook(settings: &serde_json::Value) -> bool {
    settings["hooks"]["SessionStart"]
        .as_array()
        .is_some_and(|groups| {
            groups
                .iter()
                .any(|group| group["hooks"] == serde_json::json!([our_hook(BINARY)]))
        })
}

#[test]
fn with_claude_config_dir_set_login_routes_that_folder_and_leaves_the_default_alone() {
    let stub = stub_for_logins(1);
    let sandbox = installed(&stub.url);
    std::fs::create_dir_all(sandbox.paths.claude_dir()).unwrap();
    std::fs::write(sandbox.paths.claude_settings(), r#"{"model":"opus"}"#).unwrap();
    let work = sandbox.paths.root().join("work/.claude-work");

    let ran = login_routing(&sandbox, &FakeKeyring::new(), Some(work.as_os_str()));

    let device = LinkedDevice::load(&sandbox.paths).unwrap().unwrap();
    assert_eq!(device.claude_config_dir.as_deref(), Some(work.as_path()));
    let routed = work.join("settings.json");
    assert!(has_our_hook(&json_at(&routed)), "{}", ran.out);
    assert_eq!(
        std::fs::read_to_string(sandbox.paths.claude_settings()).unwrap(),
        r#"{"model":"opus"}"#
    );
    assert_eq!(
        last_line(&ran.out),
        format!(
            "Claude Code's events now go to Warden through Guard Local (in {}).",
            routed.display()
        )
    );
}

#[test]
fn with_claude_config_dir_unset_or_empty_login_routes_the_default_and_keeps_no_folder() {
    for dir in [None, shell("")] {
        let stub = stub_for_logins(1);
        let sandbox = installed(&stub.url);

        login_routing(&sandbox, &FakeKeyring::new(), dir);

        let text = std::fs::read_to_string(sandbox.paths.device_file()).unwrap();
        assert!(!text.contains("claude_config_dir"), "{dir:?}: {text}");
        assert!(has_our_hook(&settings_of(&sandbox)), "{dir:?}");
    }
}

#[test]
fn a_relative_claude_config_dir_is_refused_before_any_request_naming_it_and_asking_for_an_absolute_path()
 {
    for dir in ["~/.claude-x", "rel/dir"] {
        let failure = refused_before_any_request(
            None,
            Request {
                claude_config_dir: shell(dir),
                ..request(Some(TEAM), Some("company"))
            },
            &FakeKeyring::new(),
        );
        assert!(
            failure.message.contains("CLAUDE_CONFIG_DIR"),
            "{dir}: {failure}"
        );
        assert!(
            failure.message.contains(&format!("{dir:?}")),
            "{dir}: {failure}"
        );
        assert!(
            failure.message.contains("absolute path"),
            "{dir}: {failure}"
        );
    }
}

#[test]
fn a_claude_config_dir_that_is_not_valid_utf8_is_refused_before_any_request() {
    // device.json can't hold it: refused before the token is issued, not after.
    use std::os::unix::ffi::OsStrExt;
    let failure = refused_before_any_request(
        None,
        Request {
            claude_config_dir: Some(OsStr::from_bytes(b"/home/ada/\xff")),
            ..request(Some(TEAM), Some("company"))
        },
        &FakeKeyring::new(),
    );
    assert!(failure.message.contains("CLAUDE_CONFIG_DIR"), "{failure}");
    assert!(failure.message.contains("UTF-8"), "{failure}");
}

#[test]
fn logging_in_again_from_another_folder_takes_guard_local_out_of_the_first_and_adds_the_hook_to_the_second()
 {
    let stub = stub_for_logins(2);
    let sandbox = installed(&stub.url);
    let keyring = FakeKeyring::new();
    let first = sandbox.paths.root().join(".claude-first");
    let second = sandbox.paths.root().join(".claude-second");
    std::fs::create_dir_all(&first).unwrap();
    std::fs::write(first.join("settings.json"), r#"{"model":"opus"}"#).unwrap();
    login_routing(&sandbox, &keyring, Some(first.as_os_str()));
    // The service's base URL, as it writes it into the routed folder.
    claude_settings::add_base_url(&sandbox.paths.claude_folder(Some(&first))).unwrap();

    let ran = login_routing(&sandbox, &keyring, Some(second.as_os_str()));

    assert_eq!(
        json_at(&first.join("settings.json")),
        serde_json::json!({ "model": "opus" })
    );
    assert!(has_our_hook(&json_at(&second.join("settings.json"))));
    assert!(
        ran.out.contains(&format!(
            "Took Guard Local's hook and its ANTHROPIC_BASE_URL out of {}, the settings an earlier login \
             routed.\n",
            first.join("settings.json").display()
        )),
        "{}",
        ran.out
    );
    let device = LinkedDevice::load(&sandbox.paths).unwrap().unwrap();
    assert_eq!(device.claude_config_dir.as_deref(), Some(second.as_path()));
}

#[test]
fn logging_in_again_from_another_folder_takes_the_trace_variables_out_of_the_first_with_the_rest() {
    let stub = stub_for_logins(2);
    let sandbox = installed(&stub.url);
    let keyring = FakeKeyring::new();
    let first = sandbox.paths.root().join(".claude-first");
    let second = sandbox.paths.root().join(".claude-second");
    std::fs::create_dir_all(&first).unwrap();
    std::fs::write(
        first.join("settings.json"),
        r#"{"model":"opus","env":{"OTHER":"1"}}"#,
    )
    .unwrap();
    login_routing(&sandbox, &keyring, Some(first.as_os_str()));
    // The service's base URL and trace variables, as it writes them into the routed folder.
    let folder = sandbox.paths.claude_folder(Some(&first));
    claude_settings::add_base_url(&folder).unwrap();
    assert_eq!(claude_settings::add_trace_variables(&folder), Ok(true));

    let ran = login_routing(&sandbox, &keyring, Some(second.as_os_str()));

    assert_eq!(
        json_at(&first.join("settings.json")),
        serde_json::json!({ "model": "opus", "env": { "OTHER": "1" } })
    );
    assert!(
        ran.out.contains(&format!(
            "Took Guard Local's hook, its ANTHROPIC_BASE_URL and its trace variables out of {}, the settings an \
             earlier login routed.\n",
            first.join("settings.json").display()
        )),
        "{}",
        ran.out
    );
    let device = LinkedDevice::load(&sandbox.paths).unwrap().unwrap();
    assert_eq!(device.claude_config_dir.as_deref(), Some(second.as_path()));
}

#[test]
fn logging_in_again_from_another_folder_holding_only_the_trace_variables_says_so() {
    let stub = stub_for_logins(2);
    let sandbox = installed(&stub.url);
    let keyring = FakeKeyring::new();
    let first = sandbox.paths.root().join(".claude-first");
    let second = sandbox.paths.root().join(".claude-second");
    login_routing(&sandbox, &keyring, Some(first.as_os_str()));
    let folder = sandbox.paths.claude_folder(Some(&first));
    claude_settings::remove(&folder).unwrap();
    assert_eq!(claude_settings::add_trace_variables(&folder), Ok(true));

    let ran = login_routing(&sandbox, &keyring, Some(second.as_os_str()));

    assert!(
        ran.out.contains(&format!(
            "Took Guard Local's trace variables out of {}, the settings an earlier login routed.\n",
            first.join("settings.json").display()
        )),
        "{}",
        ran.out
    );
}

#[test]
fn of_ours_names_each_entry_it_is_given_in_one_phrase() {
    let rows: [([bool; 3], Option<&str>); 8] = [
        ([false, false, false], None),
        ([true, false, false], Some("Guard Local's hook")),
        (
            [false, true, false],
            Some("Guard Local's ANTHROPIC_BASE_URL"),
        ),
        ([false, false, true], Some("Guard Local's trace variables")),
        (
            [true, true, false],
            Some("Guard Local's hook and its ANTHROPIC_BASE_URL"),
        ),
        (
            [true, false, true],
            Some("Guard Local's hook and its trace variables"),
        ),
        (
            [false, true, true],
            Some("Guard Local's ANTHROPIC_BASE_URL and its trace variables"),
        ),
        (
            [true, true, true],
            Some("Guard Local's hook, its ANTHROPIC_BASE_URL and its trace variables"),
        ),
    ];
    for (marked, said) in rows {
        assert_eq!(of_ours(marked).as_deref(), said, "{marked:?}");
    }
}

#[test]
fn logging_in_again_from_the_routed_folder_through_a_symlinked_parent_leaves_guard_local_in_it() {
    // #1048: the same folder written another way isn't an earlier, different folder.
    let stub = stub_for_logins(2);
    let sandbox = installed(&stub.url);
    let keyring = FakeKeyring::new();
    let root = sandbox.paths.root();
    let first = root.join("real/.claude-work");
    std::fs::create_dir_all(&first).unwrap();
    std::os::unix::fs::symlink(root.join("real"), root.join("link")).unwrap();
    login_routing(&sandbox, &keyring, Some(first.as_os_str()));
    // The service's base URL, as it writes it into the routed folder.
    claude_settings::add_base_url(&sandbox.paths.claude_folder(Some(&first))).unwrap();
    let before = json_at(&first.join("settings.json"));

    let ran = login_routing(
        &sandbox,
        &keyring,
        Some(root.join("link/.claude-work").as_os_str()),
    );

    assert!(
        !ran.out.contains("the settings an earlier login routed"),
        "{}",
        ran.out
    );
    let after = json_at(&first.join("settings.json"));
    assert!(has_our_hook(&after), "{}", ran.out);
    assert_eq!(
        after["env"]["ANTHROPIC_BASE_URL"],
        before["env"]["ANTHROPIC_BASE_URL"]
    );
    assert!(after["env"]["ANTHROPIC_BASE_URL"].is_string(), "{after}");
}

#[test]
fn logging_in_again_from_another_folder_whose_old_settings_cannot_be_changed_says_so_and_links() {
    let stub = stub_for_logins(2);
    let sandbox = installed(&stub.url);
    let keyring = FakeKeyring::new();
    let first = sandbox.paths.root().join(".claude-first");
    login_routing(&sandbox, &keyring, Some(first.as_os_str()));
    std::fs::write(first.join("settings.json"), "[\"hooks\"]").unwrap();
    let second = sandbox.paths.root().join(".claude-second");

    let ran = login_routing(&sandbox, &keyring, Some(second.as_os_str()));

    // #930 review: the first folder stays the routed one, so device.json still names the file that may hold Guard
    // Local, and `uninstall` and the next login find it.
    let line = ran
        .out
        .lines()
        .find(|line| line.starts_with("Couldn't take"))
        .unwrap_or_else(|| panic!("{}", ran.out));
    assert!(
        line.starts_with(&format!(
            "Couldn't take Guard Local's hook, its ANTHROPIC_BASE_URL and its trace variables out of {}, the \
             settings an earlier login routed (",
            first.join("settings.json").display()
        )),
        "{line}"
    );
    assert!(
        line.ends_with(&format!(
            "), so this laptop still routes {}, not {}: fix the file, then run `guard-local login` again.",
            first.display(),
            second.display()
        )),
        "{line}"
    );
    let device = LinkedDevice::load(&sandbox.paths).unwrap().unwrap();
    assert_eq!(device.claude_config_dir.as_deref(), Some(first.as_path()));
    assert!(!second.join("settings.json").exists());
}

#[test]
fn logging_in_again_from_another_folder_says_only_what_it_took_out_of_the_first() {
    // #930 review: the first folder held the hook alone (no service base URL yet), so the line names the hook alone.
    let stub = stub_for_logins(2);
    let sandbox = installed(&stub.url);
    let keyring = FakeKeyring::new();
    let first = sandbox.paths.root().join(".claude-first");
    let second = sandbox.paths.root().join(".claude-second");
    login_routing(&sandbox, &keyring, Some(first.as_os_str()));

    let ran = login_routing(&sandbox, &keyring, Some(second.as_os_str()));

    let file = first.join("settings.json");
    assert!(
        ran.out.contains(&format!(
            "Took Guard Local's hook out of {}, the settings an earlier login routed.\n",
            file.display()
        )),
        "{}",
        ran.out
    );
    assert!(
        !ran.out.contains("ANTHROPIC_BASE_URL out of"),
        "{}",
        ran.out
    );
    assert!(!has_our_hook(&json_at(&file)));
    assert!(has_our_hook(&json_at(&second.join("settings.json"))));
}

#[test]
fn logging_in_again_from_another_folder_holding_only_the_base_url_says_so() {
    let stub = stub_for_logins(2);
    let sandbox = installed(&stub.url);
    let keyring = FakeKeyring::new();
    let first = sandbox.paths.root().join(".claude-first");
    let second = sandbox.paths.root().join(".claude-second");
    login_routing(&sandbox, &keyring, Some(first.as_os_str()));
    let folder = sandbox.paths.claude_folder(Some(&first));
    claude_settings::remove(&folder).unwrap();
    claude_settings::add_base_url(&folder).unwrap();

    let ran = login_routing(&sandbox, &keyring, Some(second.as_os_str()));

    assert!(
        ran.out.contains(&format!(
            "Took Guard Local's ANTHROPIC_BASE_URL out of {}, the settings an earlier login routed.\n",
            first.join("settings.json").display()
        )),
        "{}",
        ran.out
    );
}

#[test]
fn logging_in_again_while_another_run_holds_the_lock_keeps_the_first_folder_routed() {
    // #930 review: nothing can be taken out of the first folder, so device.json goes on naming it.
    let stub = stub_for_logins(2);
    let sandbox = installed(&stub.url);
    let keyring = FakeKeyring::new();
    let first = sandbox.paths.root().join(".claude-first");
    let second = sandbox.paths.root().join(".claude-second");
    login_routing(&sandbox, &keyring, Some(first.as_os_str()));
    let held = crate::lock::InstallLock::take(&sandbox.paths).unwrap();

    let ran = login_routing(&sandbox, &keyring, Some(second.as_os_str()));
    drop(held);

    assert!(
        ran.out.contains("so this laptop still routes"),
        "{}",
        ran.out
    );
    let device = LinkedDevice::load(&sandbox.paths).unwrap().unwrap();
    assert_eq!(device.claude_config_dir.as_deref(), Some(first.as_path()));
    assert!(has_our_hook(&json_at(&first.join("settings.json"))));
    assert!(!second.join("settings.json").exists());
}

/// Asserts `failure` is login's refusal over a `device.json` it can't read, for `why`, the reason
/// `LinkedDevice::load` gives: it names the file and the reason, where Guard Local's hook may still be, and what to do.
fn assert_unreadable_device_file(sandbox: &Sandbox, failure: &Failure, why: &str) {
    assert_eq!(failure.code, 1, "{failure}");
    let message = &failure.message;
    assert!(
        message.contains("can't tell which Claude Code settings folder an earlier login routed"),
        "{message}"
    );
    assert!(message.contains(why), "{why}: {message}");
    assert!(
        message.contains(&sandbox.paths.claude_settings().display().to_string()),
        "{message}"
    );
    assert!(message.contains("CLAUDE_CONFIG_DIR"), "{message}");
    assert!(
        message
            .contains("Its hook, its ANTHROPIC_BASE_URL and its trace variables may still be in"),
        "{message}"
    );
    assert!(
        message.contains(&format!(
            "delete {} and run `guard-local login` again",
            sandbox.paths.device_file().display()
        )),
        "{message}"
    );
}

/// Guard Local's hook and its base URL are still in `first`'s settings, and none were written into `second`'s.
fn assert_first_still_routed(sandbox: &Sandbox, first: &Path, second: &Path) {
    let settings = json_at(&first.join("settings.json"));
    assert!(has_our_hook(&settings), "{settings}");
    let base_url = claude_settings::base_url(&sandbox.paths.claude_folder(Some(first)));
    assert!(matches!(base_url, Ok(Some(_))), "{base_url:?}");
    assert!(!second.join("settings.json").exists());
}

/// A way `device.json` can't be read: each row makes it so, then checks the login left it as it was.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Unreadable {
    NotJson,
    Mode000,
    ADirectory,
}

impl Unreadable {
    /// Makes `file`, a `device.json` an earlier login wrote, unreadable this way.
    fn make(self, file: &Path) {
        match self {
            Unreadable::NotJson => std::fs::write(file, "{ not json").unwrap(),
            Unreadable::Mode000 => {
                std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o000)).unwrap()
            }
            Unreadable::ADirectory => {
                std::fs::remove_file(file).unwrap();
                std::fs::create_dir(file).unwrap();
            }
        }
    }

    /// Asserts `file` is still as `make` left it, `earlier` being what the earlier login wrote.
    fn assert_left(self, file: &Path, earlier: &[u8]) {
        match self {
            Unreadable::NotJson => assert_eq!(std::fs::read(file).unwrap(), b"{ not json"),
            Unreadable::Mode000 => {
                let mode = std::fs::metadata(file).unwrap().permissions().mode();
                assert_eq!(mode & 0o777, 0, "{mode:o}");
                std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600)).unwrap();
                assert_eq!(std::fs::read(file).unwrap(), earlier);
            }
            Unreadable::ADirectory => assert_eq!(std::fs::read_dir(file).unwrap().count(), 0),
        }
    }
}

#[test]
fn a_login_over_a_device_json_it_cannot_read_is_refused_leaving_the_earlier_folder_routed() {
    // #1046: read as "no earlier login", it forgot the folder an earlier login routed and wrote over the only file
    // naming it, so nothing would ever take Guard Local out of that folder.
    // SAFETY: geteuid has no preconditions and can't fail.
    let as_root = unsafe { libc::geteuid() } == 0;
    for case in [
        Unreadable::NotJson,
        Unreadable::Mode000,
        Unreadable::ADirectory,
    ] {
        if case == Unreadable::Mode000 && as_root {
            // Root reads it anyway.
            continue;
        }
        let stub = stub_for_logins(2);
        let sandbox = installed(&stub.url);
        let first = sandbox.paths.root().join(".claude-first");
        let second = sandbox.paths.root().join(".claude-second");
        login_routing(&sandbox, &FakeKeyring::new(), Some(first.as_os_str()));
        // The service's base URL, as it writes it into the routed folder.
        claude_settings::add_base_url(&sandbox.paths.claude_folder(Some(&first))).unwrap();
        let file = sandbox.paths.device_file();
        let earlier = std::fs::read(&file).unwrap();
        case.make(&file);
        let why = LinkedDevice::load(&sandbox.paths).unwrap_err();

        let ran = login_with(
            &sandbox,
            Request {
                user_name: Some("ada"),
                claude_config_dir: Some(second.as_os_str()),
                ..request(Some(TEAM), Some("company"))
            },
            &FakeKeyring::new(),
            &TestClock::default(),
        );

        let failure = ran.result.unwrap_err();
        assert_unreadable_device_file(&sandbox, &failure, &why);
        assert_eq!(
            stub.asked().len(),
            2,
            "{case:?}: the second login asked Warden"
        );
        case.assert_left(&file, &earlier);
        assert_first_still_routed(&sandbox, &first, &second);
    }
}

#[test]
fn a_device_json_it_cannot_read_is_refused_before_the_keyring_the_kind_question_and_warden() {
    let stub = Stub::start(Vec::new());
    let sandbox = installed(&stub.url);
    write_device_file(&sandbox, "{ not json");
    let keyring = FakeKeyring::new();
    let mut terminal: &[u8] = b"Personal\n";

    let ran = login_with(
        &sandbox,
        Request {
            terminal: Some(&mut terminal),
            ..request(Some(TEAM), None)
        },
        &keyring,
        &TestClock::default(),
    );

    let failure = ran.result.unwrap_err();
    assert_unreadable_device_file(&sandbox, &failure, "isn't one Guard Local wrote");
    assert!(
        stub.asked().is_empty(),
        "it asked Warden: {:?}",
        stub.asked()
    );
    assert!(keyring.calls().is_empty(), "{:?}", keyring.calls());
    assert_eq!(terminal, b"Personal\n", "it asked the kind");
    assert!(!ran.out.contains(KIND_QUESTION), "{}", ran.out);
}

/// Time that passes only when the login sleeps, as `TestClock`'s, writing `contents` into `file` each time it does,
/// as another process might while the login polls.
struct RewritingClock<'a> {
    time: TestClock,
    file: &'a Path,
    contents: &'a str,
}

impl Clock for RewritingClock<'_> {
    fn now(&self) -> Duration {
        self.time.now()
    }

    fn sleep(&self, wait: Duration) {
        self.time.sleep(wait);
        std::fs::write(self.file, self.contents).unwrap();
    }
}

#[test]
fn a_device_json_that_becomes_unreadable_while_the_login_polls_fails_it_changing_no_settings_and_keeping_no_token()
 {
    // #1046: the read under the install lock, after the start, is handled as the one before it, not as no earlier
    // login.
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(
            201,
            issued_linking(DEVICE_ID, TOKEN, Some(DeviceLink::Verified)),
        ),
        answer(201, started(600, 5)),
        pending(),
        answer(
            201,
            issued_linking("dev_second", "wdt_second", Some(DeviceLink::Verified)),
        ),
    ]);
    let sandbox = installed(&stub.url);
    let keyring = FakeKeyring::new();
    let first = sandbox.paths.root().join(".claude-first");
    let second = sandbox.paths.root().join(".claude-second");
    login_routing(&sandbox, &keyring, Some(first.as_os_str()));
    claude_settings::add_base_url(&sandbox.paths.claude_folder(Some(&first))).unwrap();
    let file = sandbox.paths.device_file();
    let clock = RewritingClock {
        time: TestClock::default(),
        file: &file,
        contents: "{ not json",
    };

    let ran = login_with(
        &sandbox,
        Request {
            user_name: Some("ada"),
            claude_config_dir: Some(second.as_os_str()),
            ..request(Some(TEAM), Some("company"))
        },
        &keyring,
        &clock,
    );

    let failure = ran.result.unwrap_err();
    assert_eq!(
        stub.asked().len(),
        5,
        "the second login didn't get its token"
    );
    let why = LinkedDevice::load(&sandbox.paths).unwrap_err();
    assert_unreadable_device_file(&sandbox, &failure, &why);
    assert!(failure.message.contains(REGISTERED), "{failure}");
    // The same words as a device.json that can't be written.
    assert!(failure.message.contains("isn't linked"), "{failure}");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{ not json");
    assert_first_still_routed(&sandbox, &first, &second);
    assert_eq!(keyring.token(stub.url.as_str()), None);
}

/// A Device id as Warden makes them: a UUID.
const EARLIER_DEVICE: &str = "0b6c3f1e-8d2a-4c5b-9e7f-1a2b3c4d5e6f";

/// A login for `TEAM` as a Company device on a laptop whose `device.json` holds `contents` (none when `None`), and
/// what its start asked Warden.
fn start_after(contents: Option<&str>) -> serde_json::Value {
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        answer(201, issued(DEVICE_ID, TOKEN)),
    ]);
    let sandbox = installed(&stub.url);
    if let Some(contents) = contents {
        write_device_file(&sandbox, contents);
    }
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_as(&sandbox, &keyring, &clock);
    assert_eq!(ran.result, Ok(()), "{}{}", ran.out, ran.err);
    stub.asked()[0].json()
}

/// Writes `device.json` as an earlier login left it, or as anything else.
fn write_device_file(sandbox: &Sandbox, contents: &str) {
    let file = sandbox.paths.device_file();
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, contents).unwrap();
}

fn linked_json(device_id: &str, team: &str) -> String {
    serde_json::json!({ "device_id": device_id, "kind": "personal", "team": team }).to_string()
}

#[test]
fn the_start_names_the_device_this_laptop_had_in_the_same_team() {
    // #875: one laptop is one Device, so a login again names the one Warden should replace.
    assert_eq!(
        start_after(Some(&linked_json(EARLIER_DEVICE, TEAM))),
        serde_json::json!({ "team": TEAM, "kind": "company", "replaces_device_id": EARLIER_DEVICE })
    );
    // None to name: no device.json, another Team's Device, an id that isn't a UUID. (An unreadable file refuses the
    // login before its start, #1046.)
    let other_team = linked_json(EARLIER_DEVICE, "org_other");
    let not_a_uuid = linked_json("dev_first", TEAM);
    for (case, contents) in [
        ("no device.json", None),
        ("another Team's", Some(other_team.as_str())),
        ("an id that isn't a UUID", Some(not_a_uuid.as_str())),
    ] {
        assert_eq!(
            start_after(contents),
            serde_json::json!({ "team": TEAM, "kind": "company" }),
            "{case}"
        );
    }
}

/// What a Warden from before #875 answers a start with `replaces_device_id`, and `user_name` too when `both`.
fn unknown_fields(both: bool) -> String {
    let words = if both {
        "body: Unrecognized keys: \"user_name\", \"replaces_device_id\""
    } else {
        "body: Unrecognized key: \"replaces_device_id\""
    };
    serde_json::to_string(&DeviceApiError {
        code: None,
        error: words.try_into().unwrap(),
    })
    .unwrap()
}

#[test]
fn a_warden_that_refuses_replaces_device_id_is_asked_again_without_it_once() {
    for (both, user_name, first, again) in [
        (
            false,
            Some("ada"),
            serde_json::json!({
                "team": TEAM, "kind": "company", "user_name": "ada", "replaces_device_id": EARLIER_DEVICE
            }),
            serde_json::json!({ "team": TEAM, "kind": "company", "user_name": "ada" }),
        ),
        (
            false,
            None,
            serde_json::json!({ "team": TEAM, "kind": "company", "replaces_device_id": EARLIER_DEVICE }),
            serde_json::json!({ "team": TEAM, "kind": "company" }),
        ),
        (
            true,
            Some("ada"),
            serde_json::json!({
                "team": TEAM, "kind": "company", "user_name": "ada", "replaces_device_id": EARLIER_DEVICE
            }),
            serde_json::json!({ "team": TEAM, "kind": "company" }),
        ),
    ] {
        let stub = Stub::start(vec![
            answer(400, unknown_fields(both)),
            answer(201, started(600, 5)),
            answer(201, issued(DEVICE_ID, TOKEN)),
        ]);
        let sandbox = installed(&stub.url);
        write_device_file(&sandbox, &linked_json(EARLIER_DEVICE, TEAM));
        let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
        let ran = login_with(
            &sandbox,
            Request {
                user_name,
                ..request(Some(TEAM), Some("company"))
            },
            &keyring,
            &clock,
        );
        assert_eq!(
            ran.result,
            Ok(()),
            "{both} {user_name:?}: {}{}",
            ran.out,
            ran.err
        );
        let asked = stub.asked();
        assert_eq!(asked.len(), 3, "{both} {user_name:?}");
        assert_eq!(asked[0].json(), first, "{both} {user_name:?}");
        assert_eq!(asked[1].line, format!("POST {START_PATH}"));
        assert_eq!(asked[1].json(), again, "{both} {user_name:?}");
        assert_eq!(keyring.token(stub.url.as_str()), Some(TOKEN.to_owned()));
        assert_eq!(
            LinkedDevice::load(&sandbox.paths)
                .unwrap()
                .unwrap()
                .device_id,
            DEVICE_ID
        );
    }
}

#[test]
fn a_profile_taken_away_before_the_poll_stops_with_wardens_words_and_keeps_nothing() {
    // Warden's own words for it (#870), which say what to do first.
    let words = "Your Laptop profile was taken away before this laptop was linked. Ask your Admin to give you one \
                 on People, then run `guard-local login` again.";
    let stub = Stub::start(vec![
        answer(201, started(600, 5)),
        pending(),
        answer(403, refusal("no_laptop_profile", words)),
    ]);
    let sandbox = installed(&stub.url);
    let linked = linked_json(EARLIER_DEVICE, TEAM);
    write_device_file(&sandbox, &linked);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());

    let failure = login_as(&sandbox, &keyring, &clock).result.unwrap_err();

    assert_eq!(failure.code, 1);
    assert!(failure.message.contains(words), "{failure}");
    assert!(!failure.message.contains("403"), "{failure}");
    assert!(
        !failure.message.contains("while this laptop waited"),
        "{failure}"
    );
    assert_eq!(stub.asked().len(), 3, "no poll after the refusal");
    assert_eq!(keyring.token(stub.url.as_str()), None);
    assert_eq!(keyring.calls(), ["check"]);
    assert_eq!(
        std::fs::read_to_string(sandbox.paths.device_file()).unwrap(),
        linked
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
fn a_poll_with_no_answer_is_tried_again_at_the_interval_with_one_line_on_stderr() {
    // Each poll's connection is closed unanswered: a refused one would need the start's port to stop listening, and a
    // freed port could be taken by another test's stub (#995). Both reach the same `RequestError::NoAnswer`.
    let stub = Stub::start(vec![answer(201, started(15, 5)), Step::CloseUnanswered]);
    let sandbox = installed(&stub.url);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_as(&sandbox, &keyring, &clock);
    // No answer until the code expires: polled at 5 and 10 seconds, and expired at 15.
    let failure = ran.result.unwrap_err();
    assert!(failure.message.contains("guard-local login"), "{failure}");
    assert_eq!(clock.waits(), [5, 5, 5]);
    assert_eq!(ran.err.lines().count(), 1, "{}", ran.err);
    assert!(ran.err.contains(stub.url.as_str()), "{}", ran.err);
    assert_nothing_kept(&sandbox, &keyring, &stub.url);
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
    assert_nothing_kept(&sandbox, &keyring, &stub.url);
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
    assert_nothing_kept(&sandbox, &keyring, &stub.url);
}

/// Runs a login whose start gets `step`, and returns its failure, checking it stored nothing.
fn start_refused(step: Step) -> Failure {
    let stub = Stub::start(vec![step]);
    start_failing_at(&stub.url)
}

/// Runs a login against `warden` whose start fails, and returns its failure, checking it stored nothing and didn't
/// wait.
fn start_failing_at(warden: &Origin) -> Failure {
    let sandbox = installed(warden);
    let (keyring, clock) = (FakeKeyring::new(), TestClock::default());
    let ran = login_as(&sandbox, &keyring, &clock);
    let failure = ran.result.unwrap_err();
    assert_eq!(failure.code, 1);
    assert_eq!(keyring.calls(), ["check"]);
    assert_nothing_kept(&sandbox, &keyring, warden);
    assert!(clock.waits().is_empty());
    failure
}

#[test]
fn an_unknown_team_names_the_team_and_the_flag() {
    let failure = start_refused(answer(404, refusal("no_such_team", "no such Team")));
    assert!(
        failure
            .message
            .contains("Warden has no Team `org_test`: check `--team`"),
        "{failure}"
    );
    assert!(
        failure.message.ends_with(ENDS_WITH_WHERE_THE_TEAM_ID_IS),
        "{failure}"
    );
}

#[test]
fn a_rate_limited_start_names_the_wait() {
    let failure = start_refused(retry_after(429, 30, refusal("rate_limited", "slow")));
    assert!(failure.message.contains("30 seconds"), "{failure}");
}

#[test]
fn a_bad_request_says_the_servers_error() {
    let failure = start_refused(answer(400, refusal("bad_request", "team: too long")));
    assert!(failure.message.contains("team: too long"), "{failure}");
}

#[test]
fn a_start_whose_connection_is_refused_names_the_warden_url() {
    let (_refusing, warden) = refusing_origin();
    let failure = start_failing_at(&warden);
    assert!(failure.message.contains(warden.as_str()), "{failure}");
}

#[test]
fn a_500_with_a_body_that_is_not_json_names_the_status() {
    let failure = start_refused(answer(500, "<html>oops</html>".to_owned()));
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

/// A second login from the routed folder `first`, whose `device.json` can't be written, after the service wrote its
/// base URL into `first`; `settings` replaces `first`'s settings before it when given.
fn a_second_login_that_cannot_save_from(first: &Path, settings: Option<&str>) -> (Sandbox, Ran) {
    let stub = stub_for_logins(2);
    let sandbox = installed(&stub.url);
    let keyring = FakeKeyring::new();
    login_routing(&sandbox, &keyring, Some(first.as_os_str()));
    claude_settings::add_base_url(&sandbox.paths.claude_folder(Some(first))).unwrap();
    if let Some(settings) = settings {
        std::fs::write(first.join("settings.json"), settings).unwrap();
    }
    std::fs::create_dir(sandbox.paths.device_file().with_extension("json.new")).unwrap();
    let ran = login_with(
        &sandbox,
        Request {
            user_name: Some("ada"),
            claude_config_dir: Some(first.as_os_str()),
            ..request(Some(TEAM), Some("company"))
        },
        &keyring,
        &TestClock::default(),
    );
    assert_eq!(keyring.token(stub.url.as_str()), None);
    (sandbox, ran)
}

#[test]
fn a_device_json_that_cannot_be_written_takes_guard_local_out_of_the_routed_folder_before_unlinking()
 {
    // #930 review: with device.json gone the default is routed, so nothing would ever take Guard Local out of a
    // CLAUDE_CONFIG_DIR folder left with its hook and base URL.
    let root = tempfile::tempdir().unwrap();
    let first = root.path().join(".claude-first");

    let (sandbox, ran) = a_second_login_that_cannot_save_from(&first, None);

    let failure = ran.result.unwrap_err();
    assert!(failure.message.contains("isn't linked"), "{failure}");
    assert_eq!(LinkedDevice::load(&sandbox.paths), Ok(None));
    let settings = json_at(&first.join("settings.json"));
    assert!(!has_our_hook(&settings), "{settings}");
    assert_eq!(
        claude_settings::base_url(&sandbox.paths.claude_folder(Some(&first))),
        Ok(None)
    );
}

#[test]
fn a_device_json_that_cannot_be_written_is_kept_while_the_routed_folder_cannot_be_cleaned() {
    let root = tempfile::tempdir().unwrap();
    let first = root.path().join(".claude-first");

    let (sandbox, ran) = a_second_login_that_cannot_save_from(&first, Some("[\"hooks\"]"));

    let failure = ran.result.unwrap_err();
    assert!(
        failure.message.contains(&format!(
            "{} is left as it is, naming {}, as Guard Local's hook, its ANTHROPIC_BASE_URL and its trace variables \
             may still be in {} (",
            sandbox.paths.device_file().display(),
            first.display(),
            first.join("settings.json").display()
        )),
        "{failure}"
    );
    let device = LinkedDevice::load(&sandbox.paths).unwrap().unwrap();
    assert_eq!(device.claude_config_dir.as_deref(), Some(first.as_path()));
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
    assert_nothing_kept(&sandbox, &keyring, &stub.url);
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
    assert_nothing_kept(&sandbox, &keyring, &stub.url);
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
        assert!(
            failure.message.ends_with(ENDS_WITH_WHERE_THE_TEAM_ID_IS),
            "{team:?}: {failure}"
        );
    }
}

/// The sentence each refusal about `--team` ends with, after a space, saying where the Team id is (#1222). Written out
/// in full, apart from the production constant, so a change to the words fails here.
const ENDS_WITH_WHERE_THE_TEAM_ID_IS: &str = " Your Team id is in Warden: on Me under Connect your laptop, or on Setup under Laptop profiles.";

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
    assert_eq!(stub.asked()[0].json()["kind"], "personal");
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
