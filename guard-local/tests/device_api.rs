//! The Device API's Rust types against the contract: the committed `device_api` module is what the generator writes
//! from the committed OpenAPI document now, and its answers read a body with a field they don't know.

#[path = "support/device_api_generator.rs"]
mod generator;

use guard_local::device_api::DeviceApiError;

#[test]
fn the_committed_module_matches_the_document() {
    let rendered = generator::render(&generator::document_path()).unwrap_or_else(|message| {
        panic!(
            "{message}\nThen rewrite the Rust types with `{}`.",
            generator::WRITE_MODULE
        )
    });
    let committed = std::fs::read_to_string(generator::module_path()).unwrap_or_default();
    assert!(
        committed == rendered,
        "guard-local/src/device_api.rs is out of date with {}: run `{}`",
        generator::DOCUMENT,
        generator::WRITE_MODULE
    );
}

#[test]
fn a_missing_document_names_its_path_and_the_openapi_script() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("device-api-v1.json");
    let message = generator::render(&missing).unwrap_err();
    assert!(
        message.contains(&missing.display().to_string()),
        "{message}"
    );
    assert!(message.contains(generator::WRITE_DOCUMENT), "{message}");
}

#[test]
fn device_api_error_reads_the_servers_refusals() {
    let not_found: DeviceApiError = serde_json::from_str(r#"{"error":"Not found"}"#).unwrap();
    assert_eq!(&*not_found.error, "Not found");
    assert_eq!(not_found.code, None);

    let coded: DeviceApiError = serde_json::from_str(r#"{"error":"x","code":"y","later":1}"#)
        .expect("a field it doesn't know is ignored");
    assert_eq!(&*coded.error, "x");
    assert_eq!(coded.code.as_deref(), Some("y"));
}

#[test]
fn device_api_error_refuses_a_body_without_its_words() {
    for body in [r#"{}"#, r#"{"error":""}"#, r#"{"error":" \t"}"#] {
        assert!(
            serde_json::from_str::<DeviceApiError>(body).is_err(),
            "{body} was read"
        );
    }
}
