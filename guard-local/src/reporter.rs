//! The service's schedule (spec #562, "Device reports and the heartbeat"; #827): a report when it starts and every
//! `REPORT_INTERVAL`, a heartbeat every `HEARTBEAT_INTERVAL`. Each round reads `device.json` and the Device token
//! again, so a `guard-local login` after the install starts reporting without a restart.
//!
//! Blocking throughout (the keyring and `DeviceClient`), so `run` calls it from a thread of its own, never from the
//! async runtime that waits for SIGTERM (docs/research/guard-local.md, recommendation 8). Every line it logs is for
//! the journal; none holds the token.

use std::ffi::OsString;
use std::io::Write;
use std::path::PathBuf;
use std::time::Duration;

use crate::device_api::{DeviceApiError, DeviceBody, DeviceKind, DeviceProfileBody};
use crate::device_client::{DeviceApi, Reply, RequestError};
use crate::device_file::LinkedDevice;
use crate::login::Clock;
use crate::origin::Origin;
use crate::paths::Paths;
use crate::report::{self, Inputs, Kind};
use crate::token_store::TokenStore;

/// A report every hour: within the server's 12 an hour per Device.
pub const REPORT_INTERVAL: Duration = Duration::from_secs(60 * 60);
/// A heartbeat every 5 minutes: within the server's 60 an hour. A round that can't send waits this long too.
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5 * 60);
/// The longest a 429's `Retry-After` holds a route: a day. A larger one (up to `u64::MAX` seconds) would overflow
/// the time it ends, and a release build aborts on that panic, so systemd would restart the service in a loop.
pub const MAX_RETRY_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

pub const DEVICE_PATH: &str = "/api/v1/device";
pub const PROFILE_PATH: &str = "/api/v1/device/profile";
pub const REPORTS_PATH: &str = "/api/v1/device/reports";
pub const HEARTBEAT_PATH: &str = "/api/v1/device/heartbeat";

/// Logged once while the laptop isn't linked, not every round.
pub const NOT_LINKED: &str = "not linked: run `guard-local login`";

/// The container tests set `TEST_INTERVALS_VAR` to `<report ms>,<heartbeat ms>`, so the schedule runs in seconds.
/// Only in debug builds: a release binary never reads it.
pub const TEST_INTERVALS_VAR: &str = "GUARD_LOCAL_TEST_INTERVALS_MS";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Intervals {
    pub report: Duration,
    pub heartbeat: Duration,
}

impl Default for Intervals {
    fn default() -> Intervals {
        Intervals {
            report: REPORT_INTERVAL,
            heartbeat: HEARTBEAT_INTERVAL,
        }
    }
}

impl Intervals {
    /// The intervals, shortened by `TEST_INTERVALS_VAR` in a debug build.
    pub fn from_env() -> Intervals {
        #[cfg(debug_assertions)]
        if let Some(intervals) = std::env::var(TEST_INTERVALS_VAR)
            .ok()
            .and_then(|value| Intervals::parse_millis(&value))
        {
            return intervals;
        }
        Intervals::default()
    }

    fn parse_millis(value: &str) -> Option<Intervals> {
        let (report, heartbeat) = value.split_once(',')?;
        let millis = |value: &str| value.trim().parse().ok().map(Duration::from_millis);
        Some(Intervals {
            report: millis(report)?,
            heartbeat: millis(heartbeat)?,
        })
    }
}

/// What the schedule sends with, and to.
pub struct Setup<'a> {
    pub paths: &'a Paths,
    /// The configured Warden URL: the only place the token goes.
    pub warden: Origin,
    pub api: &'a dyn DeviceApi,
    pub tokens: &'a dyn TokenStore,
    /// The running binary, whose hash each report carries.
    pub binary: PathBuf,
    /// `CLAUDE_CODE_ORGANIZATION_UUID` as the service sees it.
    pub org_var: Option<OsString>,
    pub intervals: Intervals,
}

/// The schedule's state between rounds. It keeps no copy of the allowed orgs.
pub struct Reporter<'a> {
    setup: Setup<'a>,
    next_report: Duration,
    next_heartbeat: Duration,
    /// A token Warden refused with 401: nothing more is sent with it, until the keyring holds another.
    refused_token: Option<String>,
    /// Why the last round couldn't send, logged once until it changes or the laptop can send again.
    last_logged_reason: Option<String>,
}

/// Which of the two routes a round is sending.
#[derive(Debug, Clone, Copy)]
enum Route {
    Report,
    Heartbeat,
}

/// One request a round sends: the route it's for, and its method and path, as the log names them.
#[derive(Debug, Clone, Copy)]
struct Call {
    route: Route,
    method: &'static str,
    path: &'static str,
}

impl<'a> Reporter<'a> {
    /// The schedule from `start`: a report straight away, a heartbeat one interval later.
    pub fn new(setup: Setup<'a>, start: Duration) -> Reporter<'a> {
        let next_heartbeat = start + setup.intervals.heartbeat;
        Reporter {
            setup,
            next_report: start,
            next_heartbeat,
            refused_token: None,
            last_logged_reason: None,
        }
    }

    /// Runs the schedule until the process ends.
    pub fn run_forever(&mut self, clock: &dyn Clock, log: &mut dyn Write) -> ! {
        loop {
            let wait = self.round(clock.now(), log);
            clock.sleep(wait);
        }
    }

    /// Sends what's due at `now`, and says how long to wait until the next round.
    pub fn round(&mut self, now: Duration, log: &mut dyn Write) -> Duration {
        let report_due = now >= self.next_report;
        let heartbeat_due = now >= self.next_heartbeat;
        if report_due || heartbeat_due {
            match self.token(log) {
                Some(token) => {
                    let mut reported = false;
                    if report_due {
                        reported = self.report(now, &token, log);
                    }
                    if heartbeat_due {
                        // An accepted report sets last_seen_at too, so this heartbeat would tell Warden nothing; a
                        // token the report just had refused sends nothing more.
                        if reported || self.refused_token.as_deref() == Some(token.as_str()) {
                            self.next_heartbeat = now + self.setup.intervals.heartbeat;
                        } else {
                            self.heartbeat(now, &token, log);
                        }
                    }
                }
                None => {
                    let again = now + self.setup.intervals.heartbeat;
                    if report_due {
                        self.next_report = again;
                    }
                    if heartbeat_due {
                        self.next_heartbeat = again;
                    }
                }
            }
        }
        self.next_report
            .min(self.next_heartbeat)
            .saturating_sub(now)
    }

    /// The token to send with, or `None` when there's none to send (each reason logged once).
    fn token(&mut self, log: &mut dyn Write) -> Option<String> {
        let found = match LinkedDevice::load(self.setup.paths) {
            Ok(None) => Err(NOT_LINKED.to_owned()),
            Err(why) => Err(format!("{why}, so nothing is sent")),
            Ok(Some(_)) => match self.setup.tokens.load(&self.setup.warden) {
                Ok(None) => Err(NOT_LINKED.to_owned()),
                Err(why) => Err(format!(
                    "the keyring didn't answer, so nothing is sent: {why}"
                )),
                Ok(Some(token)) => Ok(token),
            },
        };
        match found {
            Ok(token) if self.refused_token.as_deref() == Some(token.as_str()) => None,
            Ok(token) => {
                self.refused_token = None;
                self.last_logged_reason = None;
                Some(token)
            }
            Err(why) => {
                if self.last_logged_reason.as_deref() != Some(why.as_str()) {
                    say(log, &why);
                    self.last_logged_reason = Some(why);
                }
                None
            }
        }
    }

    /// One report: the kind from Warden, on a Personal device its profile's allowed orgs, then the report. `true`
    /// when Warden accepted it.
    fn report(&mut self, now: Duration, token: &str, log: &mut dyn Write) -> bool {
        let Some(device) = self.get::<DeviceBody>(now, Route::Report, DEVICE_PATH, token, log)
        else {
            return false;
        };
        let allowed_orgs = match device.kind {
            DeviceKind::Company => None,
            // Fails closed: with no allowed orgs, a Personal device sends no report, never every agent.
            DeviceKind::Personal => {
                let Some(profile) =
                    self.get::<DeviceProfileBody>(now, Route::Report, PROFILE_PATH, token, log)
                else {
                    return false;
                };
                Some(
                    profile
                        .allowed_orgs
                        .into_iter()
                        .map(String::from)
                        .collect::<Vec<_>>(),
                )
            }
        };
        let kind = match &allowed_orgs {
            None => Kind::Company,
            Some(allowed_orgs) => Kind::Personal { allowed_orgs },
        };
        let built = report::build_report(&Inputs {
            paths: self.setup.paths,
            org_var: self.setup.org_var.clone(),
            binary: &self.setup.binary,
            kind,
        });
        let built = match built {
            Ok(built) => built,
            Err(why) => {
                say(log, &why);
                self.next_report = now + self.setup.intervals.heartbeat;
                return false;
            }
        };
        for note in &built.notes {
            say(log, note);
        }
        let json = match serde_json::to_vec(&built.report) {
            Ok(json) => json,
            Err(why) => {
                say(log, &format!("couldn't write the report: {why}"));
                self.next_report = now + self.setup.intervals.heartbeat;
                return false;
            }
        };
        let sent =
            self.setup
                .api
                .post_with_token(&self.setup.warden, REPORTS_PATH, token, Some(&json));
        match sent {
            Ok(reply) if (200..300).contains(&reply.status) => {
                self.next_report = now + self.setup.intervals.report;
                true
            }
            answer => {
                let call = Call {
                    route: Route::Report,
                    method: "POST",
                    path: REPORTS_PATH,
                };
                self.failed(now, call, token, answer, log);
                false
            }
        }
    }

    fn heartbeat(&mut self, now: Duration, token: &str, log: &mut dyn Write) {
        let sent = self
            .setup
            .api
            .post_with_token(&self.setup.warden, HEARTBEAT_PATH, token, None);
        match sent {
            Ok(reply) if (200..300).contains(&reply.status) => {
                self.next_heartbeat = now + self.setup.intervals.heartbeat;
            }
            answer => {
                let call = Call {
                    route: Route::Heartbeat,
                    method: "POST",
                    path: HEARTBEAT_PATH,
                };
                self.failed(now, call, token, answer, log);
            }
        }
    }

    /// GETs `path` for `route`'s round, or `None` (logged, and the route held) when it didn't answer 200 with a body
    /// that parses.
    fn get<T: serde::de::DeserializeOwned>(
        &mut self,
        now: Duration,
        route: Route,
        path: &'static str,
        token: &str,
        log: &mut dyn Write,
    ) -> Option<T> {
        match self.setup.api.get(&self.setup.warden, path, token) {
            Ok(reply) if reply.status == 200 => match serde_json::from_slice(&reply.body) {
                Ok(body) => Some(body),
                Err(_) => {
                    say(
                        log,
                        &format!(
                            "GET {path} answered 200 OK with a body Guard Local doesn't read, so {}",
                            route.skipped()
                        ),
                    );
                    self.hold(route, now + self.setup.intervals.heartbeat);
                    None
                }
            },
            answer => {
                let call = Call {
                    route,
                    method: "GET",
                    path,
                };
                self.failed(now, call, token, answer, log);
                None
            }
        }
    }

    /// What a request that wasn't accepted does: 401 stops sending with the token, 429 holds the route for its
    /// `Retry-After` (or the next round, whichever is later, and a day at most), anything else is logged and tried
    /// next round.
    fn failed(
        &mut self,
        now: Duration,
        call: Call,
        token: &str,
        answer: Result<Reply, RequestError>,
        log: &mut dyn Write,
    ) {
        let Call {
            route,
            method,
            path,
        } = call;
        let next_round = now + self.setup.intervals.heartbeat;
        let reply = match answer {
            Ok(reply) => reply,
            Err(why) => {
                say(log, &format!("{why}, so {}", route.skipped()));
                self.hold(route, next_round);
                return;
            }
        };
        let error = serde_json::from_slice::<DeviceApiError>(&reply.body)
            .map(|error| format!(": {}", *error.error))
            .unwrap_or_default();
        let answered = format!("{method} {path} answered {}{error}", reply.status_line());
        match reply.status {
            401 => {
                say(
                    log,
                    &format!(
                        "{answered}. This laptop's Device token is no longer valid, so Guard Local sends nothing \
                         more with it: run `guard-local login`"
                    ),
                );
                self.refused_token = Some(token.to_owned());
                self.hold(route, next_round);
            }
            429 => {
                let wait = Duration::from_secs(reply.retry_after.unwrap_or(0)).min(MAX_RETRY_AFTER);
                let until = (now + wait).max(next_round);
                say(
                    log,
                    &format!(
                        "{answered}, so {} for {} s",
                        route.held(),
                        until.saturating_sub(now).as_secs()
                    ),
                );
                self.hold(route, until);
            }
            _ => {
                say(log, &format!("{answered}, so {}", route.skipped()));
                self.hold(route, next_round);
            }
        }
    }

    fn hold(&mut self, route: Route, until: Duration) {
        match route {
            Route::Report => self.next_report = until,
            Route::Heartbeat => self.next_heartbeat = until,
        }
    }
}

impl Route {
    fn skipped(self) -> &'static str {
        match self {
            Route::Report => "no report this round; trying again next round",
            Route::Heartbeat => "no heartbeat this round; trying again next round",
        }
    }

    fn held(self) -> &'static str {
        match self {
            Route::Report => "no report is sent",
            Route::Heartbeat => "no heartbeat is sent",
        }
    }
}

fn say(log: &mut dyn Write, line: &str) {
    let _ = writeln!(log, "guard-local: {line}");
}

#[cfg(test)]
mod tests;
