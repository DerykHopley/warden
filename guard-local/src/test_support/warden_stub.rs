//! A Warden on a spare port of 127.0.0.1 for unit tests that send real HTTP: it answers with its steps, in order,
//! and records what each request carried.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::origin::{Origin, parse_origin};

pub enum Step {
    /// Answers the next request with this status, these headers and this body.
    Answer(u16, Vec<(&'static str, String)>, String),
    /// Sends this status and only the first half of this body, then closes: the connection drops mid-answer.
    CutOff(u16, String),
    /// From here on, accepts each connection and closes it at once, unanswered and unrecorded: the client connects,
    /// then gets no answer. The connection is made, so this is no refusal: for one, see `refusing_address`. The stub
    /// keeps its port: one it freed could be bound by another test's stub, which would then answer in its place (#995).
    CloseUnanswered,
    /// Records the next request, waits this long, then closes it unanswered: a server that's too slow to answer.
    /// The stub answers nothing else while it waits.
    Stall(Duration),
}

pub fn answer(status: u16, body: String) -> Step {
    Step::Answer(status, Vec::new(), body)
}

pub fn retry_after(status: u16, seconds: u64, body: String) -> Step {
    Step::Answer(status, vec![("Retry-After", seconds.to_string())], body)
}

/// One request the stub was sent: its method and path, its headers (names lower case) and its body.
#[derive(Debug, Clone)]
pub struct Asked {
    pub line: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Asked {
    /// The body as JSON, or `null` when it isn't JSON.
    pub fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap_or(serde_json::Value::Null)
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(found, _)| found == name)
            .map(|(_, value)| value.as_str())
    }
}

pub struct Stub {
    pub url: Origin,
    asked: Arc<Mutex<Vec<Asked>>>,
}

impl Stub {
    pub fn start(steps: Vec<Step>) -> Stub {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = parse_origin(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let asked = Arc::new(Mutex::new(Vec::new()));
        let record = Arc::clone(&asked);
        let mut steps = VecDeque::from(steps);
        std::thread::spawn(move || {
            loop {
                let Ok((stream, _)) = listener.accept() else {
                    return;
                };
                if matches!(steps.front(), Some(Step::CloseUnanswered)) {
                    continue; // drops the connection unanswered
                }
                // A connection closed before its request line (a port check) takes no step.
                let Some(request) = read_request(&stream) else {
                    continue;
                };
                let line = request.line.clone();
                record.lock().unwrap().push(request);
                respond(stream, steps.pop_front(), &line);
            }
        });
        Stub { url, asked }
    }

    pub fn asked(&self) -> Vec<Asked> {
        self.asked.lock().unwrap().clone()
    }
}

/// The request on `stream`, or `None` when it closed (or failed) before sending a request line.
fn read_request(stream: &TcpStream) -> Option<Asked> {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    match reader.read_line(&mut line) {
        Ok(0) | Err(_) => return None,
        Ok(_) => {}
    }
    let mut headers = Vec::new();
    let mut length = 0;
    loop {
        let mut header = String::new();
        match reader.read_line(&mut header) {
            Ok(0) | Err(_) => break,
            Ok(_) if header == "\r\n" => break,
            Ok(_) => {
                if let Some((name, value)) = header.split_once(':') {
                    let (name, value) = (name.to_ascii_lowercase(), value.trim().to_owned());
                    if name == "content-length" {
                        length = value.parse().unwrap_or(0);
                    }
                    headers.push((name, value));
                }
            }
        }
    }
    let mut body = vec![0; length];
    let _ = reader.read_exact(&mut body);
    Some(Asked {
        line: line
            .split_whitespace()
            .take(2)
            .collect::<Vec<_>>()
            .join(" "),
        headers,
        body,
    })
}

/// Answers the request whose method and path are `line` with `step`, or with a `500` naming it when no step is left.
fn respond(mut stream: TcpStream, step: Option<Step>, line: &str) {
    let (status, headers, body, sent) = match step {
        Some(Step::Answer(status, headers, body)) => {
            let sent = body.len();
            (status, headers, body, sent)
        }
        Some(Step::CutOff(status, body)) => {
            let sent = body.len() / 2;
            (status, Vec::new(), body, sent)
        }
        Some(Step::Stall(wait)) => {
            std::thread::sleep(wait);
            return; // drops the connection unanswered
        }
        _ => {
            // Names the request, so a test that sees this 500 can tell whose request took a step meant for it.
            let body = format!("the stub has no answer left for {line}");
            let sent = body.len();
            (500, Vec::new(), body, sent)
        }
    };
    let mut response = format!(
        "HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (name, value) in headers {
        response.push_str(&format!("{name}: {value}\r\n"));
    }
    response.push_str("\r\n");
    response.push_str(&body[..sent]);
    let _ = stream.write_all(response.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The stub's address, as `host:port`.
    fn address(stub: &Stub) -> String {
        stub.url.as_str().trim_start_matches("http://").to_owned()
    }

    /// The method and path of each request the stub recorded.
    fn lines(stub: &Stub) -> Vec<String> {
        stub.asked().into_iter().map(|asked| asked.line).collect()
    }

    /// Sends one request for `path` on a fresh connection, and gives back the whole answer as text.
    fn send(stub: &Stub, path: &str) -> std::io::Result<String> {
        let mut stream = TcpStream::connect(address(stub))?;
        stream.write_all(
            format!("GET {path} HTTP/1.1\r\nHost: stub\r\nConnection: close\r\n\r\n").as_bytes(),
        )?;
        let mut answer = String::new();
        stream.read_to_string(&mut answer)?;
        Ok(answer)
    }

    #[test]
    fn with_no_step_left_its_500_names_the_request_that_got_it() {
        let stub = Stub::start(vec![answer(200, "first".to_owned())]);
        let first = send(&stub, "/first").unwrap();
        assert!(first.starts_with("HTTP/1.1 200 "), "{first}");
        let second = send(&stub, "/second").unwrap();
        assert!(second.starts_with("HTTP/1.1 500 "), "{second}");
        assert!(second.contains("GET /second"), "{second}");
    }

    #[test]
    fn after_close_unanswered_its_port_stays_bound_and_no_request_gets_an_answer() {
        let stub = Stub::start(vec![answer(200, "first".to_owned()), Step::CloseUnanswered]);
        let first = send(&stub, "/first").unwrap();
        assert!(first.starts_with("HTTP/1.1 200 "), "{first}");
        for path in ["/second", "/third"] {
            // A reset before any answer (an error) is no answer either.
            if let Ok(answer) = send(&stub, path) {
                assert_eq!(answer, "", "{path} got an answer");
            }
        }
        let bound = TcpListener::bind(address(&stub));
        assert!(bound.is_err(), "the stub's port was freed: {bound:?}");
        assert_eq!(lines(&stub), ["GET /first"]);
    }

    #[test]
    fn a_connection_closed_before_its_request_line_takes_no_step() {
        let stub = Stub::start(vec![answer(200, "the only step".to_owned())]);
        // A port check: connected, then closed with nothing sent.
        drop(TcpStream::connect(address(&stub)).unwrap());
        let answer = send(&stub, "/asked").unwrap();
        assert!(answer.starts_with("HTTP/1.1 200 "), "{answer}");
        assert!(answer.ends_with("the only step"), "{answer}");
        assert_eq!(lines(&stub), ["GET /asked"]);
    }
}
