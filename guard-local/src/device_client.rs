//! Guard Local's HTTP client for Warden's Device API (`/api/v1`). Blocking, so a command that calls it needs no async
//! runtime, and keeps the answer as it came: the caller reads its status, `Retry-After` and body.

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

pub struct DeviceClient {
    http: reqwest::blocking::Client,
}

impl DeviceClient {
    pub fn new() -> Result<DeviceClient, String> {
        let http = reqwest::blocking::Client::builder()
            .user_agent(concat!("guard-local/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|error| with_causes("couldn't make an HTTP client", &error))?;
        Ok(DeviceClient { http })
    }

    /// POSTs `body` as JSON to `<warden><path>`. `Err` is why no answer came (a refused connection, a timeout), as a
    /// sentence naming the URL.
    pub fn post(
        &self,
        warden: &Origin,
        path: &str,
        body: &impl Serialize,
    ) -> Result<Reply, String> {
        let url = format!("{warden}{path}");
        let json = serde_json::to_vec(body).map_err(|error| error.to_string())?;
        let response = self
            .http
            .post(&url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(json)
            .send()
            .map_err(|error| with_causes(&format!("no answer from {url}"), &error))?;
        let status = response.status().as_u16();
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse().ok());
        let body = response
            .bytes()
            .map_err(|error| with_causes(&format!("no answer from {url}"), &error))?
            .to_vec();
        Ok(Reply {
            status,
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
