//! The Device API's Rust types against the contract: the committed `device_api` module is what the generator writes
//! from the committed OpenAPI document now, and its answers read a body with a field they don't know.

#[path = "support/device_api_generator.rs"]
mod generator;

use guard_local::device_api::{DeviceApiError, DeviceEventsBody};

#[test]
fn the_committed_module_matches_the_document() {
    let rendered = generator::render(&generator::document_path())
        .unwrap_or_else(|message| panic!("{message}"));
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

/// The module the generator writes from a stub document holding `schemas`, with its whitespace taken out.
fn render_stub(schemas: serde_json::Value) -> Result<String, String> {
    let dir = tempfile::tempdir().unwrap();
    let document = dir.path().join("device-api-v1.json");
    let text = serde_json::json!({ "components": { "schemas": schemas } }).to_string();
    std::fs::write(&document, text).unwrap();
    generator::render(&document).map(|code| code.split_whitespace().collect())
}

// The stubs below are written as zod's `openapi-3.0` target writes `.nullable()`, `.positive()` and `.lt()`.
#[test]
fn a_nullable_field_comes_out_as_an_option() {
    let code = render_stub(serde_json::json!({
        "Inner": { "type": "object", "properties": { "a": { "type": "string" } }, "required": ["a"] },
        "Stub": {
            "type": "object",
            "properties": {
                "note": { "nullable": true, "type": "string" },
                "inner": { "nullable": true, "allOf": [{ "$ref": "#/components/schemas/Inner" }] },
                "kind": { "nullable": true, "type": "string", "enum": ["a", "b"] }
            },
            "required": ["note", "inner", "kind"]
        }
    }))
    .unwrap();
    for field in [
        "pubnote:::std::option::Option<::std::string::String>,",
        "pubinner:::std::option::Option<Inner>,",
        "pubkind:::std::option::Option<StubKind>,",
    ] {
        assert!(code.contains(field), "{field} isn't in {code}");
    }
}

#[test]
fn an_exclusive_bound_reads_as_the_number_it_excludes() {
    let code = render_stub(serde_json::json!({
        "Stub": {
            "type": "object",
            "properties": {
                "count": {
                    "type": "integer", "minimum": 0, "exclusiveMinimum": true, "maximum": 9007199254740991_u64
                },
                "ratio": {
                    "type": "number", "minimum": 0, "exclusiveMinimum": true,
                    "maximum": 1, "exclusiveMaximum": true
                }
            },
            "required": ["count", "ratio"]
        }
    }))
    .unwrap();
    // Above 0, so at least 1.
    assert!(code.contains("pubcount:::std::num::NonZeroU64,"), "{code}");
    assert!(code.contains("pubratio:f64,"), "{code}");
}

#[test]
fn a_schema_it_cant_read_is_an_error_naming_it() {
    let message = render_stub(serde_json::json!({ "Broken": { "type": 5 } })).unwrap_err();
    assert!(message.contains("Broken"), "{message}");
}

#[test]
fn a_document_that_isnt_json_names_the_openapi_script_not_the_module_command() {
    let dir = tempfile::tempdir().unwrap();
    let document = dir.path().join("device-api-v1.json");
    std::fs::write(&document, "{").unwrap();
    let message = generator::render(&document).unwrap_err();
    assert!(message.contains(generator::WRITE_DOCUMENT), "{message}");
    assert!(!message.contains(generator::WRITE_MODULE), "{message}");
}

#[test]
fn rustfmt_gets_the_edition_from_the_crates_manifest() {
    let manifest =
        "[package]\nname = \"x\"\nedition = \"2021\"\n\n[dependencies]\nedition = \"9\"\n";
    assert_eq!(
        generator::manifest_edition(manifest),
        Ok("2021".to_string())
    );
    let message = generator::manifest_edition("[package]\nname = \"x\"\n").unwrap_err();
    assert!(message.contains("edition"), "{message}");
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
fn an_events_body_named_safeagents_check_is_a_check_or_refused() {
    let check = r#"{"session_id":"s-1","hook_event_name":"SafeAgentsCheck","tool_name":"Bash",
        "safeagents_check":"flagged","safeagents_reason":null,"safeagents_signals":[]}"#;
    assert!(matches!(
        serde_json::from_str::<DeviceEventsBody>(check),
        Ok(DeviceEventsBody::SafeAgentsCheckEvent(_))
    ));
    let hook_event = r#"{"session_id":"s-1","hook_event_name":"PostToolUse","tool_name":"Bash"}"#;
    assert!(matches!(
        serde_json::from_str::<DeviceEventsBody>(hook_event),
        Ok(DeviceEventsBody::DeviceAgentEventBody(_))
    ));
    // The server answers 400 to these: the hook event's name pattern leaves SafeAgentsCheck to the check (#1068).
    for body in [
        check.replace("flagged", "passed"),
        check.replace(r#","safeagents_signals":[]"#, ""),
    ] {
        assert!(
            serde_json::from_str::<DeviceEventsBody>(&body).is_err(),
            "{body} was read"
        );
    }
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
