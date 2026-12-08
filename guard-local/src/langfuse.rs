//! A Company device's Langfuse target, held in memory only, and the round that reads it (spec #562, slice 18b-1).
//!
//! The service reads the Device's profile once when it starts and once every heartbeat interval, on a thread of its
//! own. It holds the target only after a 200 whose `langfuse` is one, and drops it at the first round that doesn't
//! confirm it: a `null`, a refusal, an answer it can't read, no answer, or no link or token to ask with. It never sends
//! on a target Warden hasn't just confirmed. The local relay (`relay`) forwards traces with the target it holds.
//!
//! The key goes nowhere but this process's memory and the relay's request to Langfuse: never a file, never a settings
//! file, never a log line. `LangfuseTarget` prints the host alone; the generated `DeviceLangfuseTarget` is converted the
//! moment it's read and never logged.

pub mod checks;
pub mod relay;
#[cfg(test)]
mod testing;
#[cfg(test)]
mod tests;

use std::fmt;
use std::io::Write;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::device_api::{DeviceApiError, DeviceLangfuseTarget, DeviceProfileBody};
use crate::device_client::DeviceApi;
use crate::device_file::LinkedDevice;
use crate::login::Clock;
use crate::origin::Origin;
use crate::paths::Paths;
use crate::reporter::PROFILE_PATH;
use crate::token_store::TokenStore;

use relay::RelayListen;

/// Where the relay listens, on 127.0.0.1: never 8787 (a developer's own proxy) nor 8899 (SafeAgents').
pub const RELAY_PORT: u16 = 8898;

/// Langfuse's OTLP/HTTP traces endpoint, under the target's host.
pub const OTEL_TRACES_PATH: &str = "/api/public/otel/v1/traces";

/// Debug builds only: another Langfuse host, a stub over `http://127.0.0.1` in the tests. A release binary never reads
/// it.
pub const TEST_HOST_VAR: &str = "GUARD_LOCAL_TEST_LANGFUSE_HOST";

/// The company's Langfuse host and the Laptop profile's Application key, as the service holds them. Its `Debug` prints
/// the host and neither key half.
#[derive(Clone, PartialEq, Eq)]
pub struct LangfuseTarget {
    host: String,
    public_key: String,
    secret_key: String,
}

impl LangfuseTarget {
    pub fn host(&self) -> &str {
        &self.host
    }
}

impl From<DeviceLangfuseTarget> for LangfuseTarget {
    fn from(target: DeviceLangfuseTarget) -> LangfuseTarget {
        LangfuseTarget {
            host: target.host.into(),
            public_key: target.public_key.into(),
            secret_key: target.secret_key.into(),
        }
    }
}

impl fmt::Debug for LangfuseTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LangfuseTarget")
            .field("host", &self.host)
            .finish_non_exhaustive()
    }
}

/// The target the round holds and the relay sends with: shared between their two threads.
#[derive(Clone, Default)]
pub struct HeldTarget(Arc<Mutex<Option<LangfuseTarget>>>);

impl HeldTarget {
    /// The target held now, or `None`.
    pub fn get(&self) -> Option<LangfuseTarget> {
        self.lock().clone()
    }

    /// Holds `target` (or none), and gives back what was held before.
    fn replace(&self, target: Option<LangfuseTarget>) -> Option<LangfuseTarget> {
        std::mem::replace(&mut *self.lock(), target)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<LangfuseTarget>> {
        // A panic while it was held can't leave the target half-written: it's replaced whole.
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// What decides whether Guard Local's trace variables belong in Claude Code's settings, as the round last found it
/// (`model_path::apply_wired` reads it). Never the key.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Wiring {
    /// Warden's last answer gave a Langfuse target. Only a definite no (a 200 holding none, a 401 or 403, no link or
    /// no token) makes it false; no answer leaves it as it was, so a Warden that's briefly away doesn't take the trace
    /// variables out, while the relay, holding no target, sends nothing.
    pub target: bool,
    /// The relay is listening on its port.
    pub relay_bound: bool,
}

impl Wiring {
    /// Both hold: Claude Code's traces have somewhere to go.
    pub fn wired(self) -> bool {
        self.target && self.relay_bound
    }
}

/// The round's `Wiring`, shared with the thread that applies Claude Code's settings.
#[derive(Clone, Default)]
pub struct TraceWiring(Arc<Mutex<Wiring>>);

impl TraceWiring {
    /// The wiring now.
    pub fn now(&self) -> Wiring {
        *self.lock()
    }

    /// A wiring that holds `wiring`, for the tests.
    #[cfg(test)]
    pub(crate) fn of(wiring: Wiring) -> TraceWiring {
        TraceWiring(Arc::new(Mutex::new(wiring)))
    }

    /// Sets the wiring to `wiring`, as a round would, for the tests.
    #[cfg(test)]
    pub(crate) fn set(&self, wiring: Wiring) {
        self.change(|now| *now = wiring);
    }

    fn change(&self, change: impl FnOnce(&mut Wiring)) {
        change(&mut self.lock());
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Wiring> {
        // Two flags, each written whole: a panic while it was held can't leave them half-written.
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Why the round holds no target: what it logs, and whether Warden (or the laptop) said no for certain.
struct NoTarget {
    why: String,
    definite: bool,
}

impl NoTarget {
    fn definite(why: impl Into<String>) -> NoTarget {
        NoTarget {
            why: why.into(),
            definite: true,
        }
    }

    fn unanswered(why: impl Into<String>) -> NoTarget {
        NoTarget {
            why: why.into(),
            definite: false,
        }
    }
}

/// The address the service's relay listens on: `127.0.0.1:RELAY_PORT`.
pub fn relay_address() -> SocketAddr {
    SocketAddr::from((Ipv4Addr::LOCALHOST, RELAY_PORT))
}

/// The Langfuse host the relay sends to: the target's, or in a debug build `TEST_HOST_VAR`'s value when it's set.
pub fn langfuse_host_from(host: &str, test_var: Option<String>) -> String {
    #[cfg(debug_assertions)]
    if let Some(test_host) = test_var.filter(|value| !value.is_empty()) {
        return test_host.trim_end_matches('/').to_owned();
    }
    #[cfg(not(debug_assertions))]
    let _ = test_var;
    host.to_owned()
}

/// `TEST_HOST_VAR` from this process's environment, read only in a debug build.
#[cfg(debug_assertions)]
pub fn test_host() -> Option<String> {
    std::env::var(TEST_HOST_VAR).ok()
}

/// A release build never reads `TEST_HOST_VAR`.
#[cfg(not(debug_assertions))]
pub fn test_host() -> Option<String> {
    None
}

/// What the round reads the profile with, and how often.
pub struct Setup<'a> {
    pub paths: &'a Paths,
    /// The configured Warden URL: the only place the token goes.
    pub warden: Origin,
    pub api: &'a dyn DeviceApi,
    pub tokens: &'a dyn TokenStore,
    /// The heartbeat interval: one profile read each.
    pub interval: Duration,
}

/// The Langfuse round's state: the target it shares with the relay, the relay until its port is bound, and the last
/// reason it logged for holding none.
pub struct LangfuseRound<'a> {
    setup: Setup<'a>,
    held: HeldTarget,
    wiring: TraceWiring,
    relay: Option<RelayListen>,
    last_said: Option<String>,
}

impl<'a> LangfuseRound<'a> {
    /// A round that holds its target in `held`, says in `wiring` whether there's one and whether the relay listens,
    /// and binds `relay`'s port at its first round (or a later one, while another program holds it).
    pub fn new(
        setup: Setup<'a>,
        held: HeldTarget,
        wiring: TraceWiring,
        relay: Option<RelayListen>,
    ) -> LangfuseRound<'a> {
        LangfuseRound {
            setup,
            held,
            wiring,
            relay,
            last_said: None,
        }
    }

    /// Runs a round now and one each interval, until the process ends.
    pub fn run_forever(&mut self, clock: &dyn Clock, log: &mut dyn Write) -> ! {
        loop {
            let wait = self.round(log);
            clock.sleep(wait);
        }
    }

    /// Binds the relay's port if it isn't yet, reads the profile, holds or drops the target, and says how long to wait
    /// until the next round.
    pub fn round(&mut self, log: &mut dyn Write) -> Duration {
        if let Some(relay) = &mut self.relay
            && relay.try_start(log)
        {
            self.relay = None;
            self.wiring.change(|wiring| wiring.relay_bound = true);
        }
        match self.read_target() {
            Ok(target) => {
                self.wiring.change(|wiring| wiring.target = true);
                self.hold(target, log);
            }
            Err(NoTarget { why, definite }) => {
                if definite {
                    self.wiring.change(|wiring| wiring.target = false);
                }
                self.hold_none(why, log);
            }
        }
        self.setup.interval
    }

    /// The target Warden confirms this round, or why there's none.
    fn read_target(&self) -> Result<LangfuseTarget, NoTarget> {
        let Setup {
            paths,
            warden,
            api,
            tokens,
            ..
        } = &self.setup;
        match LinkedDevice::load(paths) {
            Ok(Some(_)) => {}
            Ok(None) => return Err(NoTarget::definite("this laptop isn't linked")),
            Err(why) => return Err(NoTarget::unanswered(why)),
        }
        // Never `load`: an unlock prompt would hold the round, and the target with it, until the person answers it. A
        // locked keyring holds no target.
        let token = match tokens.load_without_prompt(warden) {
            Ok(Some(token)) => token,
            Ok(None) => return Err(NoTarget::definite("no Device token in the keyring")),
            Err(why) => {
                return Err(NoTarget::unanswered(format!(
                    "the keyring didn't answer: {why}"
                )));
            }
        };
        let reply = api
            .get(warden, PROFILE_PATH, &token)
            .map_err(|why| NoTarget::unanswered(why.to_string()))?;
        if reply.status != 200 {
            let error = serde_json::from_slice::<DeviceApiError>(&reply.body)
                .map(|error| format!(": {}", *error.error))
                .unwrap_or_default();
            let why = format!("GET {PROFILE_PATH} answered {}{error}", reply.status_line());
            // A refusal is Warden's answer; a 5xx or a 429 is no answer yet.
            return Err(if matches!(reply.status, 401 | 403) {
                NoTarget::definite(why)
            } else {
                NoTarget::unanswered(why)
            });
        }
        // The parse error isn't logged: it could quote a value from the body.
        let Ok(profile) = serde_json::from_slice::<DeviceProfileBody>(&reply.body) else {
            return Err(NoTarget::unanswered(format!(
                "GET {PROFILE_PATH} answered 200 OK with a body Guard Local doesn't read"
            )));
        };
        profile.langfuse.map(LangfuseTarget::from).ok_or_else(|| {
            NoTarget::definite(
                "Warden's profile answer holds none (the Device isn't a Company device, or its Laptop profile has \
                 no Application key that opens)",
            )
        })
    }

    fn hold(&mut self, target: LangfuseTarget, log: &mut dyn Write) {
        let host = target.host.clone();
        let before = self.held.replace(Some(target.clone()));
        if before.as_ref() != Some(&target) {
            say(log, &format!("now holding a Langfuse target for {host}"));
        }
        self.last_said = None;
    }

    fn hold_none(&mut self, why: String, log: &mut dyn Write) {
        let before = self.held.replace(None);
        if before.is_some() || self.last_said.as_deref() != Some(why.as_str()) {
            say(log, &format!("no Langfuse target: {why}"));
            self.last_said = Some(why);
        }
    }
}

fn say(log: &mut dyn Write, line: &str) {
    let _ = writeln!(log, "guard-local: {line}");
}
