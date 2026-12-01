//! The Warden URL `service install` takes: an `http` or `https` origin, nothing more.

use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OriginError {
    Empty,
    NotAUrl(String),
    Scheme(String),
    NotAnOrigin(String),
}

impl fmt::Display for OriginError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            OriginError::Empty => write!(
                f,
                "--warden-url is empty. Give Warden's address, like https://warden.example.com: \
                 the install command on Warden's Me page has it."
            ),
            OriginError::NotAUrl(given) => write!(
                f,
                "--warden-url {given:?} isn't a URL. Give Warden's address, like https://warden.example.com."
            ),
            OriginError::Scheme(scheme) => write!(
                f,
                "--warden-url must start with http:// or https://, not {scheme}://. \
                 Give Warden's address, like https://warden.example.com."
            ),
            OriginError::NotAnOrigin(given) => write!(
                f,
                "--warden-url {given:?} has more than an origin. Give only the scheme, host and port, \
                 like https://warden.example.com, with no path, query or user name."
            ),
        }
    }
}

impl std::error::Error for OriginError {}

/// A checked Warden origin, `scheme://host[:port]` with no trailing slash. Stored as that string in the config.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Origin(String);

impl Origin {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for Origin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// The origin, as `scheme://host[:port]` with no trailing slash.
pub fn parse_origin(given: &str) -> Result<Origin, OriginError> {
    let trimmed = given.trim();
    if trimmed.is_empty() {
        return Err(OriginError::Empty);
    }
    let url = url::Url::parse(trimmed).map_err(|_| OriginError::NotAUrl(given.to_owned()))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(OriginError::Scheme(url.scheme().to_owned()));
    }
    let only_origin = url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none();
    if !only_origin {
        return Err(OriginError::NotAnOrigin(given.to_owned()));
    }
    Ok(Origin(url.origin().ascii_serialization()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn origin(given: &str) -> String {
        parse_origin(given).unwrap().as_str().to_owned()
    }

    #[test]
    fn http_and_https_origins_are_taken() {
        assert_eq!(origin("http://warden.test"), "http://warden.test");
        assert_eq!(
            origin("https://warden.example.com"),
            "https://warden.example.com"
        );
        assert_eq!(origin("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
    }

    #[test]
    fn a_trailing_slash_and_upper_case_are_normalised() {
        assert_eq!(
            origin("HTTPS://Warden.Example.com/"),
            "https://warden.example.com"
        );
    }

    #[test]
    fn an_empty_url_is_refused() {
        assert_eq!(parse_origin(""), Err(OriginError::Empty));
        assert_eq!(parse_origin("  "), Err(OriginError::Empty));
    }

    #[test]
    fn another_scheme_is_refused() {
        assert_eq!(
            parse_origin("ftp://x"),
            Err(OriginError::Scheme("ftp".into()))
        );
        assert_eq!(
            parse_origin("file:///etc"),
            Err(OriginError::Scheme("file".into()))
        );
    }

    #[test]
    fn a_path_query_fragment_or_user_is_refused() {
        for given in [
            "https://x/path",
            "https://x/?q=1",
            "https://x/#top",
            "https://ada@x",
            "https://ada:pw@x",
        ] {
            assert_eq!(
                parse_origin(given),
                Err(OriginError::NotAnOrigin(given.into())),
                "{given}"
            );
        }
    }

    #[test]
    fn text_that_is_no_url_is_refused() {
        assert_eq!(
            parse_origin("warden.test"),
            Err(OriginError::NotAUrl("warden.test".into()))
        );
        assert_eq!(
            parse_origin("http://"),
            Err(OriginError::NotAUrl("http://".into()))
        );
    }

    #[test]
    fn each_refusal_says_what_to_give() {
        for error in [
            OriginError::Empty,
            OriginError::NotAUrl("x".into()),
            OriginError::Scheme("ftp".into()),
            OriginError::NotAnOrigin("https://x/p".into()),
        ] {
            assert!(
                error.to_string().contains("https://warden.example.com"),
                "{error}"
            );
        }
    }
}
