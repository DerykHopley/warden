//! What a Device's report holds (spec #562, "Device reports and the heartbeat"; #827): whether Claude Code is
//! installed and the org its login is in, and the running binary's SHA-256. Built from inputs a test can fake: the
//! paths, the environment's org variable, the binary's path, and the Device's kind with its allowed orgs.
//!
//! Where Claude Code keeps its login's org is docs/research/guard-local.md, recommendation 9. Guard Local reads only
//! that field of `.claude.json`, never runs `claude`, and makes no network call to find it.

use std::ffi::OsString;
use std::io::{self, Read};
use std::path::Path;

use sha2::{Digest, Sha256};

use crate::device_api::{
    DeviceAgentLogin, DeviceAgentLoginAgent, DeviceAgentLoginLoginOrg, DeviceReportBody,
    GuardLocalBuild,
};
use crate::paths::Paths;

/// The variable Claude Code's login org can be set by, which wins over `.claude.json` (recommendation 9).
pub const ORG_VAR: &str = "CLAUDE_CODE_ORGANIZATION_UUID";

/// Which agents a report lists: every one on a Company device; on a Personal device only those signed in to one
/// of its profile's allowed orgs (story 11, the spec's secure default).
#[derive(Debug, Clone, Copy)]
pub enum Kind<'a> {
    Company,
    Personal { allowed_orgs: &'a [String] },
}

/// What a report is built from.
pub struct Inputs<'a> {
    pub paths: &'a Paths,
    /// `CLAUDE_CODE_ORGANIZATION_UUID` as the service sees it.
    pub org_var: Option<OsString>,
    /// The running binary's file (`std::env::current_exe()`).
    pub binary: &'a Path,
    pub kind: Kind<'a>,
}

/// A report, and a line for the log for each org source that couldn't be used. A note names the file or variable
/// and why, never what it holds.
#[derive(Debug)]
pub struct Built {
    pub report: DeviceReportBody,
    pub notes: Vec<String>,
}

/// The report, or `Err` with a sentence when the running binary can't be hashed: then no report goes this round.
pub fn build_report(inputs: &Inputs) -> Result<Built, String> {
    let mut notes = Vec::new();
    let sha256 = sha256_file(inputs.binary).map_err(|error| {
        format!(
            "couldn't hash this binary ({}), so no report goes this round: {error}",
            inputs.binary.display()
        )
    })?;
    let guard_local = GuardLocalBuild {
        sha256: sha256
            .as_str()
            .try_into()
            .map_err(|error| format!("this binary's hash isn't one Warden reads: {error}"))?,
        version: env!("CARGO_PKG_VERSION")
            .try_into()
            .map_err(|error| format!("this binary's version isn't one Warden reads: {error}"))?,
    };
    let mut agents = Vec::new();
    if claude_code_installed(inputs.paths) {
        let org = login_org(inputs.paths, inputs.org_var.as_ref(), &mut notes);
        let listed = match (inputs.kind, &org) {
            (Kind::Company, _) => true,
            (Kind::Personal { allowed_orgs }, Some(org)) => allowed_orgs
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(org)),
            (Kind::Personal { .. }, None) => false,
        };
        if listed {
            agents.push(DeviceAgentLogin {
                agent: DeviceAgentLoginAgent::ClaudeCode,
                login_org: org,
            });
        }
    }
    Ok(Built {
        report: DeviceReportBody {
            agents,
            guard_local,
            plugin: None,
            safeagents: None,
        },
        notes,
    })
}

/// Claude Code is installed when the root holds `.claude.json` or a `.claude` folder.
fn claude_code_installed(paths: &Paths) -> bool {
    paths.claude_json().exists() || paths.claude_dir().is_dir()
}

/// Claude Code's login's org, lower case: the variable when set and not empty, else `.claude.json`'s
/// `oauthAccount.organizationUuid`, else `None` (signed out). A source that's there but unusable counts as `None`,
/// with a note; a bad variable doesn't fall back to the file, as Claude Code itself would use the variable.
fn login_org(
    paths: &Paths,
    org_var: Option<&OsString>,
    notes: &mut Vec<String>,
) -> Option<DeviceAgentLoginLoginOrg> {
    if let Some(value) = org_var.filter(|value| !value.is_empty()) {
        let org = value.to_str().and_then(org_uuid);
        if org.is_none() {
            notes.push(format!(
                "{ORG_VAR} isn't an org UUID, so Claude Code's login is reported as signed out"
            ));
        }
        return org;
    }
    let file = paths.claude_json();
    let unusable = |why: &str| {
        format!(
            "{} {why}, so Claude Code's login is reported as signed out",
            file.display()
        )
    };
    let text = match std::fs::read(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return None,
        Err(error) => {
            notes.push(unusable(&format!("couldn't be read ({})", error.kind())));
            return None;
        }
    };
    // serde_json's message can quote what it read, so only its position goes in the note.
    let json: serde_json::Value = match serde_json::from_slice(&text) {
        Ok(json) => json,
        Err(error) => {
            notes.push(unusable(&format!(
                "isn't JSON (line {}, column {})",
                error.line(),
                error.column()
            )));
            return None;
        }
    };
    match json
        .get("oauthAccount")
        .and_then(|account| account.get("organizationUuid"))
    {
        None | Some(serde_json::Value::Null) => None,
        Some(value) => {
            let org = value.as_str().and_then(org_uuid);
            if org.is_none() {
                notes.push(unusable(
                    "has an oauthAccount.organizationUuid that isn't a UUID",
                ));
            }
            org
        }
    }
}

/// `value` as a lower-case org UUID, as Warden stores one, or `None` when it isn't a UUID.
fn org_uuid(value: &str) -> Option<DeviceAgentLoginLoginOrg> {
    DeviceAgentLoginLoginOrg::try_from(value.to_ascii_lowercase()).ok()
}

/// The SHA-256 of the file at `path`, as 64 lower-case hex digits, read in chunks.
pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut chunk = vec![0; 64 * 1024];
    loop {
        let read = match file.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        hasher.update(&chunk[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORG_A: &str = "0f1e2d3c-4b5a-4968-8776-655443322110";
    const ORG_B: &str = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
    /// The SHA-256 of "abc" (FIPS 180-2's example).
    const ABC_SHA256: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    struct Laptop {
        root: tempfile::TempDir,
        paths: Paths,
    }

    impl Laptop {
        fn new() -> Laptop {
            let root = tempfile::tempdir().unwrap();
            let paths = Paths::at(root.path().join("home")).unwrap();
            std::fs::create_dir_all(paths.root()).unwrap();
            std::fs::write(root.path().join("guard-local"), "abc").unwrap();
            Laptop { root, paths }
        }

        fn signed_in_to(org: &str) -> Laptop {
            let laptop = Laptop::new();
            laptop.claude_json(&format!(
                r#"{{"oauthAccount":{{"emailAddress":"ada@example.com","organizationUuid":"{org}"}},"numStartups":3}}"#
            ));
            laptop
        }

        fn claude_json(&self, text: &str) {
            std::fs::write(self.paths.claude_json(), text).unwrap();
        }

        fn binary(&self) -> std::path::PathBuf {
            self.root.path().join("guard-local")
        }

        fn build(&self, kind: Kind, org_var: Option<&str>) -> Built {
            build_report(&Inputs {
                paths: &self.paths,
                org_var: org_var.map(OsString::from),
                binary: &self.binary(),
                kind,
            })
            .unwrap()
        }
    }

    fn agents(built: &Built) -> Vec<(String, Option<String>)> {
        built
            .report
            .agents
            .iter()
            .map(|login| {
                (
                    login.agent.to_string(),
                    login.login_org.as_ref().map(|org| org.to_string()),
                )
            })
            .collect()
    }

    fn claude_code(org: Option<&str>) -> Vec<(String, Option<String>)> {
        vec![("claude-code".to_owned(), org.map(str::to_owned))]
    }

    fn allowed_a() -> Vec<String> {
        vec![ORG_A.to_owned()]
    }

    #[test]
    fn a_company_device_lists_claude_code_with_its_org_its_version_and_hash() {
        let laptop = Laptop::signed_in_to(ORG_B);
        let built = laptop.build(Kind::Company, None);
        assert_eq!(agents(&built), claude_code(Some(ORG_B)));
        assert_eq!(*built.report.guard_local.sha256, ABC_SHA256);
        assert_eq!(*built.report.guard_local.version, env!("CARGO_PKG_VERSION"));
        assert!(built.report.safeagents.is_none() && built.report.plugin.is_none());
        assert!(built.notes.is_empty(), "{:?}", built.notes);
        let json = serde_json::to_value(&built.report).unwrap();
        assert_eq!(json["safeagents"], serde_json::Value::Null);
        assert_eq!(json["plugin"], serde_json::Value::Null);
    }

    #[test]
    fn a_personal_device_lists_claude_code_signed_in_to_an_allowed_org() {
        let laptop = Laptop::signed_in_to(ORG_A);
        let allowed = allowed_a();
        let built = laptop.build(
            Kind::Personal {
                allowed_orgs: &allowed,
            },
            None,
        );
        assert_eq!(agents(&built), claude_code(Some(ORG_A)));
    }

    #[test]
    fn a_personal_device_leaves_out_another_org_and_never_sends_it() {
        let laptop = Laptop::signed_in_to(ORG_B);
        let allowed = allowed_a();
        let built = laptop.build(
            Kind::Personal {
                allowed_orgs: &allowed,
            },
            None,
        );
        assert_eq!(agents(&built), []);
        let json = serde_json::to_string(&built.report).unwrap();
        assert!(!json.contains(ORG_B), "{json}");
    }

    #[test]
    fn signed_out_is_left_out_on_a_personal_device_and_listed_as_null_on_a_company_one() {
        let laptop = Laptop::new();
        laptop.claude_json(r#"{"numStartups":3}"#);
        let allowed = allowed_a();
        let personal = laptop.build(
            Kind::Personal {
                allowed_orgs: &allowed,
            },
            None,
        );
        assert_eq!(agents(&personal), []);
        let company = laptop.build(Kind::Company, None);
        assert_eq!(agents(&company), claude_code(None));
        assert!(company.notes.is_empty(), "{:?}", company.notes);
    }

    #[test]
    fn an_upper_case_org_counts_as_allowed_and_is_sent_lower_case() {
        let laptop = Laptop::signed_in_to(&ORG_A.to_uppercase());
        let allowed = allowed_a();
        let built = laptop.build(
            Kind::Personal {
                allowed_orgs: &allowed,
            },
            None,
        );
        assert_eq!(agents(&built), claude_code(Some(ORG_A)));
        let upper_allowed = vec![ORG_A.to_uppercase()];
        let laptop = Laptop::signed_in_to(ORG_A);
        let built = laptop.build(
            Kind::Personal {
                allowed_orgs: &upper_allowed,
            },
            None,
        );
        assert_eq!(agents(&built), claude_code(Some(ORG_A)));
    }

    #[test]
    fn the_variable_wins_over_claude_json() {
        let laptop = Laptop::signed_in_to(ORG_B);
        let built = laptop.build(Kind::Company, Some(ORG_A));
        assert_eq!(agents(&built), claude_code(Some(ORG_A)));
    }

    #[test]
    fn an_empty_variable_falls_back_to_claude_json() {
        let laptop = Laptop::signed_in_to(ORG_B);
        let built = laptop.build(Kind::Company, Some(""));
        assert_eq!(agents(&built), claude_code(Some(ORG_B)));
    }

    #[test]
    fn a_variable_that_is_not_a_uuid_counts_as_signed_out_with_a_note_naming_it() {
        let laptop = Laptop::signed_in_to(ORG_B);
        let built = laptop.build(Kind::Company, Some("secret-not-a-uuid"));
        assert_eq!(agents(&built), claude_code(None));
        assert_eq!(built.notes.len(), 1, "{:?}", built.notes);
        assert!(built.notes[0].contains(ORG_VAR), "{:?}", built.notes);
        assert!(!built.notes[0].contains("secret"), "{:?}", built.notes);
    }

    #[test]
    fn claude_json_without_oauth_account_gives_null() {
        let laptop = Laptop::new();
        laptop.claude_json(
            r#"{"userID":"abc","organizationUuid":"0f1e2d3c-4b5a-4968-8776-655443322110"}"#,
        );
        let built = laptop.build(Kind::Company, None);
        assert_eq!(agents(&built), claude_code(None));
    }

    #[test]
    fn claude_json_that_is_not_json_gives_null_and_a_note_naming_the_file_not_its_contents() {
        let laptop = Laptop::new();
        laptop.claude_json("secret-token-text {");
        let built = laptop.build(Kind::Company, None);
        assert_eq!(agents(&built), claude_code(None));
        assert_eq!(built.notes.len(), 1, "{:?}", built.notes);
        let note = &built.notes[0];
        assert!(
            note.contains(&laptop.paths.claude_json().display().to_string()),
            "{note}"
        );
        assert!(note.contains("isn't JSON"), "{note}");
        assert!(!note.contains("secret"), "{note}");
        assert_eq!(
            *built.report.guard_local.sha256, ABC_SHA256,
            "the report still goes"
        );
    }

    #[test]
    fn an_organization_uuid_that_is_not_a_uuid_gives_null_and_a_note_without_it() {
        let laptop = Laptop::new();
        laptop.claude_json(r#"{"oauthAccount":{"organizationUuid":"ada-secret@example.com"}}"#);
        let built = laptop.build(Kind::Company, None);
        assert_eq!(agents(&built), claude_code(None));
        assert_eq!(built.notes.len(), 1, "{:?}", built.notes);
        let note = &built.notes[0];
        assert!(
            note.contains(&laptop.paths.claude_json().display().to_string()),
            "{note}"
        );
        assert!(!note.contains("secret"), "{note}");
    }

    #[test]
    fn with_no_claude_json_and_no_claude_folder_agents_is_empty() {
        let laptop = Laptop::new();
        let built = laptop.build(Kind::Company, Some(ORG_A));
        assert_eq!(agents(&built), []);
        assert!(built.notes.is_empty(), "{:?}", built.notes);
    }

    #[test]
    fn a_claude_folder_alone_means_installed_and_signed_out() {
        let laptop = Laptop::new();
        std::fs::create_dir(laptop.paths.claude_dir()).unwrap();
        let built = laptop.build(Kind::Company, None);
        assert_eq!(agents(&built), claude_code(None));
        assert!(built.notes.is_empty(), "{:?}", built.notes);
    }

    #[test]
    fn claude_code_outside_the_root_is_not_seen() {
        // The temp folder above the root holds Claude Code's files; the root doesn't.
        let laptop = Laptop::new();
        std::fs::write(laptop.root.path().join(".claude.json"), "{}").unwrap();
        std::fs::create_dir(laptop.root.path().join(".claude")).unwrap();
        let built = laptop.build(Kind::Company, None);
        assert_eq!(agents(&built), []);
    }

    #[test]
    fn sha256_file_hashes_a_temp_file_as_lower_case_hex() {
        let laptop = Laptop::new();
        assert_eq!(sha256_file(&laptop.binary()).unwrap(), ABC_SHA256);
        let big = laptop.root.path().join("big");
        std::fs::write(&big, vec![b'a'; 1_000_000]).unwrap();
        assert_eq!(
            sha256_file(&big).unwrap(),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    #[test]
    fn a_binary_it_cannot_read_builds_no_report() {
        let laptop = Laptop::signed_in_to(ORG_A);
        let error = build_report(&Inputs {
            paths: &laptop.paths,
            org_var: None,
            binary: &laptop.root.path().join("gone"),
            kind: Kind::Company,
        })
        .unwrap_err();
        assert!(error.contains("couldn't hash this binary"), "{error}");
    }
}
