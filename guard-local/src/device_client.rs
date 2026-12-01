//! Guard Local's HTTP client for Warden's Device API (`/api/v1`). Blocking, so a command that calls it needs no async
//! runtime, and keeps the answer as it came: the caller reads its status, `Retry-After` and body.

use std::fmt;
use std::sync::OnceLock;
use std::time::Duration;

use serde::Serialize;

use crate::origin::Origin;

/// One answer from Warden: its status, its `Retry-After` in seconds when it sent one, and its body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    pub status: u16,
    pub retry_after: Option<u64>,
    pub body: Vec<u8>,
}

impl Reply {
    /// The status as a person reads it: `503 Service Unavailable`.
    pub fn status_line(&self) -> String {
        match reqwest::StatusCode::from_u16(self.status) {
            Ok(code) => code.to_string(),
            Err(_) => self.status.to_string(),
        }
    }
}

/// Why a POST brought back no `Reply`. Each holds a sentence naming the URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PostError {
    /// No answer came: a refused connection, a timeout, or no HTTP client to send with.
    NoAnswer(String),
    /// Warden answered with this status, but the body was cut off: what it said can't be known.
    CutOff(u16, String),
    /// Warden answered with a redirect, which Guard Local doesn't follow: the Device token goes only to the
    /// configured Warden URL.
    Redirects(String),
}

impl fmt::Display for PostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PostError::NoAnswer(said) | PostError::CutOff(_, said) | PostError::Redirects(said) => {
                f.write_str(said)
            }
        }
    }
}

/// Made on its first request, so a command that stops on a local check never builds a TLS client.
#[derive(Default)]
pub struct DeviceClient {
    http: OnceLock<Result<reqwest::blocking::Client, String>>,
}

impl DeviceClient {
    pub fn new() -> DeviceClient {
        DeviceClient::default()
    }

    fn http(&self) -> Result<&reqwest::blocking::Client, PostError> {
        self.http
            .get_or_init(|| {
                reqwest::blocking::Client::builder()
                    .user_agent(concat!("guard-local/", env!("CARGO_PKG_VERSION")))
                    .connect_timeout(Duration::from_secs(10))
                    .timeout(Duration::from_secs(30))
                    // A redirect could carry the poll, and the token it brings back, to another host.
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .map_err(|error| with_causes("couldn't make an HTTP client", &error))
            })
            .as_ref()
            .map_err(|said| PostError::NoAnswer(said.clone()))
    }

    /// POSTs `body` as JSON to `<warden><path>`, following no redirect.
    pub fn post(
        &self,
        warden: &Origin,
        path: &str,
        body: &impl Serialize,
    ) -> Result<Reply, PostError> {
        let url = format!("{warden}{path}");
        let json =
            serde_json::to_vec(body).map_err(|error| PostError::NoAnswer(error.to_string()))?;
        let response = self
            .http()?
            .post(&url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(json)
            .send()
            .map_err(|error| {
                PostError::NoAnswer(with_causes(&format!("no answer from {url}"), &error))
            })?;
        let status = response.status();
        if status.is_redirection() {
            let to = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .map_or_else(String::new, |location| format!(" to {location}"));
            return Err(PostError::Redirects(format!(
                "the Warden URL redirects: {url} answered {status}{to}. Guard Local follows no redirect; run \
                 `guard-local service install --warden-url <url>` with the address it ends at."
            )));
        }
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse().ok());
        let body = response
            .bytes()
            .map_err(|error| {
                PostError::CutOff(
                    status.as_u16(),
                    with_causes(
                        &format!("{url} answered {status}, but the answer was cut off"),
                        &error,
                    ),
                )
            })?
            .to_vec();
        Ok(Reply {
            status: status.as_u16(),
            retry_after,
            body,
        })
    }
}

/// reqwest's error after `what`, with each cause it wraps: "error sending request" alone doesn't say the connection
/// was refused, nor "builder error" what the builder lacked.
fn with_causes(what: &str, error: &reqwest::Error) -> String {
    let mut said = format!("{what}: {error}");
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        said.push_str(&format!(": {cause}"));
        source = cause.source();
    }
    said
}
