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

/// Why a request (a GET or a POST) brought back no `Reply`. Each but `BadToken` holds a sentence naming the URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequestError {
    /// No answer came: a refused connection, a timeout, or no HTTP client to send with.
    NoAnswer(String),
    /// Warden answered with this status, but the body was cut off: what it said can't be known.
    CutOff(u16, String),
    /// Warden answered with a redirect, which Guard Local doesn't follow: the Device token goes only to the
    /// configured Warden URL.
    Redirects(String),
    /// The Device token in the keyring can't go in an `Authorization` header, so nothing was sent.
    BadToken,
}

impl fmt::Display for RequestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RequestError::NoAnswer(said)
            | RequestError::CutOff(_, said)
            | RequestError::Redirects(said) => f.write_str(said),
            RequestError::BadToken => f.write_str(
                "the Device token in the keyring isn't one Guard Local can send; run `guard-local login` again",
            ),
        }
    }
}

/// How long a request waits for its whole answer, unless the client says otherwise.
const WAIT: Duration = Duration::from_secs(30);
/// How long a request waits to connect, within its whole wait.
const CONNECT_WAIT: Duration = Duration::from_secs(10);

/// Made on its first request, so a command that stops on a local check never builds a TLS client.
pub struct DeviceClient {
    http: OnceLock<Result<reqwest::blocking::Client, String>>,
    wait: Duration,
}

impl Default for DeviceClient {
    fn default() -> DeviceClient {
        DeviceClient::waiting_at_most(WAIT)
    }
}

impl DeviceClient {
    pub fn new() -> DeviceClient {
        DeviceClient::default()
    }

    /// A client whose every request gives up after `wait`, connecting included: `status` waits only a moment.
    pub fn waiting_at_most(wait: Duration) -> DeviceClient {
        DeviceClient {
            http: OnceLock::new(),
            wait,
        }
    }

    fn http(&self) -> Result<&reqwest::blocking::Client, RequestError> {
        self.http
            .get_or_init(|| {
                reqwest::blocking::Client::builder()
                    .user_agent(concat!("guard-local/", env!("CARGO_PKG_VERSION")))
                    .connect_timeout(CONNECT_WAIT.min(self.wait))
                    .timeout(self.wait)
                    // A redirect could carry the poll, and the token it brings back, to another host.
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .map_err(|error| with_causes("couldn't make an HTTP client", &error))
            })
            .as_ref()
            .map_err(|said| RequestError::NoAnswer(said.clone()))
    }

    /// POSTs `body` as JSON to `<warden><path>`, following no redirect.
    pub fn post(
        &self,
        warden: &Origin,
        path: &str,
        body: &impl Serialize,
    ) -> Result<Reply, RequestError> {
        let json =
            serde_json::to_vec(body).map_err(|error| RequestError::NoAnswer(error.to_string()))?;
        self.send(warden, path, None, Method::Post(Some(json)))
    }

    /// Sends `method` to `<warden><path>`, with the Device token as a bearer when there's one, following no
    /// redirect.
    fn send(
        &self,
        warden: &Origin,
        path: &str,
        token: Option<&str>,
        method: Method,
    ) -> Result<Reply, RequestError> {
        let url = format!("{warden}{path}");
        let http = self.http()?;
        let mut request = match method {
            Method::Get => http.get(&url),
            Method::Post(Some(json)) => http
                .post(&url)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(json),
            // An empty body has a known length, so reqwest sends `Content-Length: 0`: with no body it sends no length,
            // and Cloud Run refuses that POST with 411 Length Required (#1680).
            Method::Post(None) => http.post(&url).body(Vec::new()),
        };
        if let Some(token) = token {
            let mut bearer = reqwest::header::HeaderValue::try_from(format!("Bearer {token}"))
                .map_err(|_| RequestError::BadToken)?;
            bearer.set_sensitive(true);
            request = request.header(reqwest::header::AUTHORIZATION, bearer);
        }
        let response = request.send().map_err(|error| {
            RequestError::NoAnswer(with_causes(&format!("no answer from {url}"), &error))
        })?;
        let status = response.status();
        if status.is_redirection() {
            let to = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .map_or_else(String::new, |location| format!(" to {location}"));
            return Err(RequestError::Redirects(format!(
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
                RequestError::CutOff(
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

enum Method {
    Get,
    /// A POST, with its JSON body or none.
    Post(Option<Vec<u8>>),
}

/// The Device API's requests that carry the Device token, which the service sends: a trait, so its schedule is
/// tested behind a fake Warden. The token goes only to `warden`, as `Authorization: Bearer`, and is never logged.
pub trait DeviceApi {
    /// GETs `<warden><path>`.
    fn get(&self, warden: &Origin, path: &str, token: &str) -> Result<Reply, RequestError>;
    /// POSTs `json` (or an empty body) to `<warden><path>`.
    fn post_with_token(
        &self,
        warden: &Origin,
        path: &str,
        token: &str,
        json: Option<&[u8]>,
    ) -> Result<Reply, RequestError>;
}

impl DeviceApi for DeviceClient {
    fn get(&self, warden: &Origin, path: &str, token: &str) -> Result<Reply, RequestError> {
        self.send(warden, path, Some(token), Method::Get)
    }

    fn post_with_token(
        &self,
        warden: &Origin,
        path: &str,
        token: &str,
        json: Option<&[u8]>,
    ) -> Result<Reply, RequestError> {
        let method = Method::Post(json.map(<[u8]>::to_vec));
        self.send(warden, path, Some(token), method)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::warden_stub::{Step, Stub, answer};

    fn no_content() -> Step {
        answer(204, String::new())
    }

    #[test]
    fn get_sends_the_token_as_a_bearer_to_the_warden_path() {
        let stub = Stub::start(vec![answer(200, "{}".to_owned())]);
        let reply = DeviceClient::new()
            .get(&stub.url, "/api/v1/device", "wdt_secret")
            .unwrap();
        assert_eq!(
            (reply.status, reply.body.as_slice()),
            (200, b"{}".as_slice())
        );
        let sent = &stub.asked()[0];
        assert_eq!(sent.line, "GET /api/v1/device");
        assert_eq!(sent.header("authorization"), Some("Bearer wdt_secret"));
    }

    #[test]
    fn post_with_token_sends_the_token_and_the_json_body() {
        let stub = Stub::start(vec![no_content()]);
        let reply = DeviceClient::new()
            .post_with_token(
                &stub.url,
                "/api/v1/device/reports",
                "wdt_secret",
                Some(br#"{"a":1}"#),
            )
            .unwrap();
        assert_eq!(reply.status, 204);
        let sent = &stub.asked()[0];
        assert_eq!(sent.line, "POST /api/v1/device/reports");
        assert_eq!(sent.header("authorization"), Some("Bearer wdt_secret"));
        assert_eq!(sent.header("content-type"), Some("application/json"));
        assert_eq!(sent.body, br#"{"a":1}"#);
    }

    #[test]
    fn post_with_token_and_no_body_sends_an_empty_one() {
        let stub = Stub::start(vec![no_content()]);
        let reply = DeviceClient::new()
            .post_with_token(&stub.url, "/api/v1/device/heartbeat", "wdt_secret", None)
            .unwrap();
        assert_eq!(reply.status, 204);
        let sent = &stub.asked()[0];
        assert_eq!(sent.line, "POST /api/v1/device/heartbeat");
        assert_eq!(sent.header("authorization"), Some("Bearer wdt_secret"));
        assert!(sent.body.is_empty());
    }

    #[test]
    fn post_with_token_and_no_body_says_its_length_is_zero() {
        // Cloud Run's front end refuses a POST with no Content-Length with 411 Length Required (#1680).
        let stub = Stub::start(vec![no_content()]);
        DeviceClient::new()
            .post_with_token(&stub.url, "/api/v1/device/heartbeat", "wdt_secret", None)
            .unwrap();
        let sent = &stub.asked()[0];
        assert_eq!(sent.header("content-length"), Some("0"));
    }

    #[test]
    fn an_authenticated_request_follows_no_redirect_and_never_names_the_token() {
        let stub = Stub::start(vec![Step::Answer(
            307,
            vec![("Location", "http://127.0.0.1:9/elsewhere".to_owned())],
            String::new(),
        )]);
        let error = DeviceClient::new()
            .get(&stub.url, "/api/v1/device", "wdt_secret")
            .unwrap_err();
        assert!(matches!(error, RequestError::Redirects(_)), "{error:?}");
        assert!(!error.to_string().contains("wdt_secret"), "{error}");
    }

    #[test]
    fn a_client_waiting_at_most_a_while_stops_at_it_when_warden_never_answers() {
        // Bound, so the connection is taken, but never accepted, so no answer comes.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let warden =
            crate::origin::parse_origin(&format!("http://{}", listener.local_addr().unwrap()))
                .unwrap();
        let started = std::time::Instant::now();
        let error = DeviceClient::waiting_at_most(Duration::from_millis(300))
            .get(&warden, "/api/v1/device", "wdt_secret")
            .unwrap_err();
        assert!(matches!(error, RequestError::NoAnswer(_)), "{error:?}");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );
        assert!(!error.to_string().contains("wdt_secret"), "{error}");
    }

    #[test]
    fn a_token_that_cannot_go_in_a_header_sends_nothing_and_never_names_it() {
        let stub = Stub::start(vec![no_content()]);
        let error = DeviceClient::new()
            .get(&stub.url, "/api/v1/device", "wdt_secret\nX-Other: 1")
            .unwrap_err();
        assert_eq!(error, RequestError::BadToken);
        assert!(!error.to_string().contains("wdt_secret"), "{error}");
        assert!(error.to_string().contains("guard-local login"), "{error}");
        assert!(stub.asked().is_empty(), "{:?}", stub.asked());
    }
}
