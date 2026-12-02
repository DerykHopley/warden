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
        let json =
            serde_json::to_vec(body).map_err(|error| PostError::NoAnswer(error.to_string()))?;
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
    ) -> Result<Reply, PostError> {
        let url = format!("{warden}{path}");
        let http = self.http()?;
        let mut request = match method {
            Method::Get => http.get(&url),
            Method::Post(Some(json)) => http
                .post(&url)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(json),
            Method::Post(None) => http.post(&url),
        };
        if let Some(token) = token {
            let mut bearer = reqwest::header::HeaderValue::try_from(format!("Bearer {token}"))
                .map_err(|_| {
                    PostError::NoAnswer(
                        "the Device token in the keyring isn't one Guard Local can send; run \
                         `guard-local login` again"
                            .to_owned(),
                    )
                })?;
            bearer.set_sensitive(true);
            request = request.header(reqwest::header::AUTHORIZATION, bearer);
        }
        let response = request.send().map_err(|error| {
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

enum Method {
    Get,
    /// A POST, with its JSON body or none.
    Post(Option<Vec<u8>>),
}

/// The Device API's requests that carry the Device token, which the service sends: a trait, so its schedule is
/// tested behind a fake Warden. The token goes only to `warden`, as `Authorization: Bearer`, and is never logged.
pub trait DeviceApi {
    /// GETs `<warden><path>`.
    fn get(&self, warden: &Origin, path: &str, token: &str) -> Result<Reply, PostError>;
    /// POSTs `json` (or an empty body) to `<warden><path>`.
    fn post_with_token(
        &self,
        warden: &Origin,
        path: &str,
        token: &str,
        json: Option<&[u8]>,
    ) -> Result<Reply, PostError>;
}

impl DeviceApi for DeviceClient {
    fn get(&self, warden: &Origin, path: &str, token: &str) -> Result<Reply, PostError> {
        self.send(warden, path, Some(token), Method::Get)
    }

    fn post_with_token(
        &self,
        warden: &Origin,
        path: &str,
        token: &str,
        json: Option<&[u8]>,
    ) -> Result<Reply, PostError> {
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
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    use super::*;
    use crate::origin::parse_origin;

    /// What one request carried: its request line, its headers (names lower case) and its body.
    struct Sent {
        line: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }

    /// A Warden on a spare port that answers one request with `response` and sends back what it was sent.
    fn one_answer(response: &'static str) -> (Origin, mpsc::Receiver<Sent>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = parse_origin(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let mut headers = Vec::new();
            let mut length = 0;
            loop {
                let mut header = String::new();
                if reader.read_line(&mut header).unwrap() == 0 || header == "\r\n" {
                    break;
                }
                let (name, value) = header.split_once(':').unwrap();
                let (name, value) = (name.to_ascii_lowercase(), value.trim().to_owned());
                if name == "content-length" {
                    length = value.parse().unwrap();
                }
                headers.push((name, value));
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let mut stream = stream;
            stream.write_all(response.as_bytes()).unwrap();
            let line = line.trim_end().to_owned();
            tx.send(Sent {
                line,
                headers,
                body,
            })
            .unwrap();
        });
        (url, rx)
    }

    fn header<'a>(sent: &'a Sent, name: &str) -> Option<&'a str> {
        sent.headers
            .iter()
            .find(|(found, _)| found == name)
            .map(|(_, value)| value.as_str())
    }

    const NO_CONTENT: &str = "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n";

    #[test]
    fn get_sends_the_token_as_a_bearer_to_the_warden_path() {
        let (warden, sent) =
            one_answer("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
        let reply = DeviceClient::new()
            .get(&warden, "/api/v1/device", "wdt_secret")
            .unwrap();
        assert_eq!(
            (reply.status, reply.body.as_slice()),
            (200, b"{}".as_slice())
        );
        let sent = sent.recv().unwrap();
        assert_eq!(sent.line, "GET /api/v1/device HTTP/1.1");
        assert_eq!(header(&sent, "authorization"), Some("Bearer wdt_secret"));
    }

    #[test]
    fn post_with_token_sends_the_token_and_the_json_body() {
        let (warden, sent) = one_answer(NO_CONTENT);
        let reply = DeviceClient::new()
            .post_with_token(
                &warden,
                "/api/v1/device/reports",
                "wdt_secret",
                Some(br#"{"a":1}"#),
            )
            .unwrap();
        assert_eq!(reply.status, 204);
        let sent = sent.recv().unwrap();
        assert_eq!(sent.line, "POST /api/v1/device/reports HTTP/1.1");
        assert_eq!(header(&sent, "authorization"), Some("Bearer wdt_secret"));
        assert_eq!(header(&sent, "content-type"), Some("application/json"));
        assert_eq!(sent.body, br#"{"a":1}"#);
    }

    #[test]
    fn post_with_token_and_no_body_sends_an_empty_one() {
        let (warden, sent) = one_answer(NO_CONTENT);
        let reply = DeviceClient::new()
            .post_with_token(&warden, "/api/v1/device/heartbeat", "wdt_secret", None)
            .unwrap();
        assert_eq!(reply.status, 204);
        let sent = sent.recv().unwrap();
        assert_eq!(sent.line, "POST /api/v1/device/heartbeat HTTP/1.1");
        assert_eq!(header(&sent, "authorization"), Some("Bearer wdt_secret"));
        assert!(sent.body.is_empty());
    }

    #[test]
    fn an_authenticated_request_follows_no_redirect_and_never_names_the_token() {
        let (warden, _sent) = one_answer(
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:9/elsewhere\r\n\
             Content-Length: 0\r\nConnection: close\r\n\r\n",
        );
        let error = DeviceClient::new()
            .get(&warden, "/api/v1/device", "wdt_secret")
            .unwrap_err();
        assert!(matches!(error, PostError::Redirects(_)), "{error:?}");
        assert!(!error.to_string().contains("wdt_secret"), "{error}");
    }

    #[test]
    fn a_retry_after_comes_back_with_the_reply() {
        let (warden, _sent) = one_answer(
            "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 900\r\nContent-Length: 0\r\n\
             Connection: close\r\n\r\n",
        );
        let reply = DeviceClient::new()
            .post_with_token(&warden, "/api/v1/device/heartbeat", "wdt_secret", None)
            .unwrap();
        assert_eq!((reply.status, reply.retry_after), (429, Some(900)));
    }
}
