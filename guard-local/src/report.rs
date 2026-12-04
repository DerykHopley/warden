//! What a Device's report holds (spec #562, "Device reports and the heartbeat"; #827): whether Claude Code is
//! installed and the org its login is in, the running binary's SHA-256, and, on a Company device, how many Claude
//! settings folders it has besides the routed one (#1053). Built from inputs a test can fake: the paths, the
//! environment's org variable, the binary's path, and the Device's kind with its allowed orgs.
//!
//! Where Claude Code keeps its login's org is docs/research/guard-local.md, recommendation 9. Guard Local reads only
//! that field of `.claude.json`, never runs `claude`, and makes no network call to find it.

use std::ffi::OsString;
use std::io::{self, Read};
use std::path::Path;

use sha2::{Digest, Sha256};

use crate::device_api::{
    DeviceAgentLogin, DeviceAgentLoginAgent, DeviceAgentLoginLoginOrg, DeviceReportBody,
    GuardLocalBuild, InstalledHash, InstalledHashSha256,
};
use crate::device_file::routed_claude_folder;
use crate::paths::{self, ClaudeFolder, Paths};
use crate::safeagents;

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

/// The report, or `Err` with a sentence when the running binary can't be hashed, or `device.json` can't be read so
/// which Claude Code settings folder login routed isn't known: then no report goes this round.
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
    // Which settings folder login routed is unknown: the default's org could be another login's, so none goes.
    let folder = routed_claude_folder(inputs.paths)
        .map_err(|why| format!("no report goes this round: {why}"))?;
    if claude_code_installed(&folder) {
        let org = login_org(&folder, inputs.org_var.as_ref(), &mut notes);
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
    // Story 11: a second folder on a Personal device is the developer's own, so its count isn't sent.
    let other_claude_folders = match inputs.kind {
        Kind::Company => Some(other_claude_folders_count(
            inputs.paths,
            &folder,
            &mut notes,
        )),
        Kind::Personal { .. } => None,
    };
    let safeagents = safeagents_hash(inputs.paths, &mut notes);
    Ok(Built {
        report: DeviceReportBody {
            agents,
            guard_local,
            other_claude_folders,
            plugin: None,
            safeagents,
        },
        notes,
    })
}

/// The most other Claude settings folders a report counts: Warden refuses a larger count, so one is sent as this.
const OTHER_CLAUDE_FOLDERS_MAX: usize = 100;

/// How many Claude settings folders this laptop has besides `routed` (`paths::other_claude_folders`, #1053), up to
/// `OTHER_CLAUDE_FOLDERS_MAX`: a count, never a path. When the root can't be listed, only the default folder is
/// checked (1 when `<root>/.claude.json` exists and the default isn't `routed`), with a note naming the root and why.
fn other_claude_folders_count(
    paths: &Paths,
    routed: &ClaudeFolder,
    notes: &mut Vec<String>,
) -> i64 {
    let count = match paths::other_claude_folders(paths, routed) {
        Ok(found) => found.len(),
        Err(why) => {
            notes.push(format!(
                "{why}, so the report counts only the default Claude settings folder among the others"
            ));
            let default = paths.default_claude_folder();
            usize::from(default.claude_json().exists() && !default.same_as(routed))
        }
    };
    count.min(OTHER_CLAUDE_FOLDERS_MAX) as i64
}

/// The installed SafeAgents' manifest hash (research row 10), `None` when it isn't installed or can't be hashed
/// (with a note saying why).
fn safeagents_hash(paths: &Paths, notes: &mut Vec<String>) -> Option<InstalledHash> {
    let hashed = safeagents::installed_hash(&safeagents::Layout::new(paths))?;
    let sha256 = hashed
        .map_err(|error| error.to_string())
        .and_then(|sha256| {
            InstalledHashSha256::try_from(sha256).map_err(|error| error.to_string())
        });
    match sha256 {
        Ok(sha256) => Some(InstalledHash { sha256 }),
        Err(error) => {
            notes.push(format!(
                "couldn't hash the installed SafeAgents, so the report sends none: {error}"
            ));
            None
        }
    }
}

/// Claude Code is installed when the routed settings folder, or its `.claude.json`, is there.
fn claude_code_installed(folder: &ClaudeFolder) -> bool {
    folder.claude_json().exists() || folder.dir().is_dir()
}

/// Claude Code's login's org, lower case: the variable when set and not empty, else the routed folder's
/// `.claude.json`'s `oauthAccount.organizationUuid`, else `None` (signed out). A source that's there but unusable
/// counts as `None`, with a note; a bad variable doesn't fall back to the file, as Claude Code itself would use the
/// variable. `guard-local hook` reads it the same way, to send only an org session's events.
pub fn login_org(
    folder: &ClaudeFolder,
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
    let file = folder.claude_json();
    let unusable = |why: &str| {
        format!(
            "{} {why}, so Claude Code's login is reported as signed out",
            file.display()
        )
    };
    let text = match std::fs::read(file) {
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
    use crate::test_support::laptop::{ABC_SHA256, ORG_A, ORG_B, TempLaptop as Laptop};

    fn build(laptop: &Laptop, kind: Kind, org_var: Option<&str>) -> Built {
        build_report(&Inputs {
            paths: &laptop.paths,
            org_var: org_var.map(OsString::from),
            binary: &laptop.binary(),
            kind,
        })
        .unwrap()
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
        let built = build(&laptop, Kind::Company, None);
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
    fn with_a_routed_folder_the_agent_and_its_org_come_from_its_claude_json_not_the_roots() {
        let laptop = Laptop::signed_in_to(ORG_B);
        let work = laptop.dir.path().join("work/.claude-work");
        laptop.route(&work);
        let before = agents(&build(&laptop, Kind::Company, None));
        assert!(before.is_empty(), "not there yet: {before:?}");

        std::fs::create_dir_all(&work).unwrap();
        std::fs::write(
            work.join(".claude.json"),
            format!(r#"{{"oauthAccount":{{"organizationUuid":"{ORG_A}"}}}}"#),
        )
        .unwrap();

        let built = build(&laptop, Kind::Company, None);
        assert_eq!(agents(&built), claude_code(Some(ORG_A)));
        assert!(built.notes.is_empty(), "{:?}", built.notes);
    }

    /// SafeAgents' files where uv installs them under the laptop's root; its `site-packages`.
    fn safeagents_files(laptop: &Laptop) -> std::path::PathBuf {
        let layout = crate::safeagents::Layout::new(&laptop.paths);
        let site = layout
            .tool_dir()
            .join("safeagents/lib/python3.12/site-packages");
        for (file, text) in [
            ("safeagents/__init__.py", "init"),
            ("atif_scan/__init__.py", "abc"),
            ("safeagents-0.0.1.dist-info/RECORD", "record"),
            ("atif_scan-0.8.15.dist-info/RECORD", "record"),
        ] {
            std::fs::create_dir_all(site.join(file).parent().unwrap()).unwrap();
            std::fs::write(site.join(file), text).unwrap();
        }
        site
    }

    #[test]
    fn a_laptop_with_an_install_under_way_sends_no_safeagents_hash() {
        // The supervisor hasn't marked the install complete: uv may still be writing it, or stopped partway.
        let laptop = Laptop::signed_in_to(ORG_B);
        safeagents_files(&laptop);
        let built = build(&laptop, Kind::Company, None);
        assert!(built.report.safeagents.is_none());
        assert!(built.notes.is_empty(), "{:?}", built.notes);
    }

    #[test]
    fn a_laptop_with_safeagents_installed_reports_its_manifest_hash() {
        let laptop = Laptop::signed_in_to(ORG_B);
        let site = safeagents_files(&laptop);
        crate::safeagents::mark_installed(
            &crate::safeagents::Layout::new(&laptop.paths),
            crate::safeagents::SAFEAGENTS_PIN,
        )
        .unwrap();
        let built = build(&laptop, Kind::Company, None);
        let sent = built.report.safeagents.expect("the SafeAgents hash");
        assert_eq!(
            *sent.sha256,
            crate::safeagents::manifest_hash(&site).unwrap()
        );
        assert!(built.notes.is_empty(), "{:?}", built.notes);
    }

    #[test]
    fn a_personal_device_lists_claude_code_signed_in_to_an_allowed_org() {
        let laptop = Laptop::signed_in_to(ORG_A);
        let allowed = allowed_a();
        let built = build(
            &laptop,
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
        let built = build(
            &laptop,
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
        let personal = build(
            &laptop,
            Kind::Personal {
                allowed_orgs: &allowed,
            },
            None,
        );
        assert_eq!(agents(&personal), []);
        let company = build(&laptop, Kind::Company, None);
        assert_eq!(agents(&company), claude_code(None));
        assert!(company.notes.is_empty(), "{:?}", company.notes);
    }

    #[test]
    fn an_upper_case_org_counts_as_allowed_and_is_sent_lower_case() {
        let laptop = Laptop::signed_in_to(&ORG_A.to_uppercase());
        let allowed = allowed_a();
        let built = build(
            &laptop,
            Kind::Personal {
                allowed_orgs: &allowed,
            },
            None,
        );
        assert_eq!(agents(&built), claude_code(Some(ORG_A)));
        let upper_allowed = vec![ORG_A.to_uppercase()];
        let laptop = Laptop::signed_in_to(ORG_A);
        let built = build(
            &laptop,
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
        let built = build(&laptop, Kind::Company, Some(ORG_A));
        assert_eq!(agents(&built), claude_code(Some(ORG_A)));
    }

    #[test]
    fn an_empty_variable_falls_back_to_claude_json() {
        let laptop = Laptop::signed_in_to(ORG_B);
        let built = build(&laptop, Kind::Company, Some(""));
        assert_eq!(agents(&built), claude_code(Some(ORG_B)));
    }

    #[test]
    fn a_variable_that_is_not_a_uuid_counts_as_signed_out_with_a_note_naming_it() {
        let laptop = Laptop::signed_in_to(ORG_B);
        let built = build(&laptop, Kind::Company, Some("secret-not-a-uuid"));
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
        let built = build(&laptop, Kind::Company, None);
        assert_eq!(agents(&built), claude_code(None));
    }

    #[test]
    fn claude_json_that_is_not_json_gives_null_and_a_note_naming_the_file_not_its_contents() {
        let laptop = Laptop::new();
        laptop.claude_json("secret-token-text {");
        let built = build(&laptop, Kind::Company, None);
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
        let built = build(&laptop, Kind::Company, None);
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
        let built = build(&laptop, Kind::Company, Some(ORG_A));
        assert_eq!(agents(&built), []);
        assert!(built.notes.is_empty(), "{:?}", built.notes);
    }

    #[test]
    fn a_claude_folder_alone_means_installed_and_signed_out() {
        let laptop = Laptop::new();
        std::fs::create_dir(laptop.paths.claude_dir()).unwrap();
        let built = build(&laptop, Kind::Company, None);
        assert_eq!(agents(&built), claude_code(None));
        assert!(built.notes.is_empty(), "{:?}", built.notes);
    }

    #[test]
    fn claude_code_outside_the_root_is_not_seen() {
        // The temp folder above the root holds Claude Code's files; the root doesn't.
        let laptop = Laptop::new();
        std::fs::write(laptop.dir.path().join(".claude.json"), "{}").unwrap();
        std::fs::create_dir(laptop.dir.path().join(".claude")).unwrap();
        let built = build(&laptop, Kind::Company, None);
        assert_eq!(agents(&built), []);
    }

    /// Makes `<root>/<name>/.claude.json`: a Claude settings folder besides the default.
    fn other_folder(laptop: &Laptop, name: &str) {
        let dir = laptop.paths.root().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".claude.json"), "{}").unwrap();
    }

    /// The report as JSON, as it's sent.
    fn sent(built: &Built) -> serde_json::Value {
        serde_json::to_value(&built.report).unwrap()
    }

    #[test]
    fn a_company_device_sends_how_many_other_claude_folders_it_has_and_never_a_path() {
        let laptop = Laptop::signed_in_to(ORG_B);
        assert_eq!(
            sent(&build(&laptop, Kind::Company, None))["other_claude_folders"],
            0
        );

        other_folder(&laptop, ".claude-personal");
        let built = build(&laptop, Kind::Company, None);
        assert_eq!(sent(&built)["other_claude_folders"], 1);
        assert!(built.notes.is_empty(), "{:?}", built.notes);
        let json = serde_json::to_string(&built.report).unwrap();
        assert!(!json.contains("claude-personal"), "{json}");
    }

    #[test]
    fn a_company_device_with_101_other_claude_folders_sends_100() {
        let laptop = Laptop::signed_in_to(ORG_B);
        for n in 0..101 {
            other_folder(&laptop, &format!(".claude-{n:03}"));
        }
        let built = build(&laptop, Kind::Company, None);
        assert_eq!(sent(&built)["other_claude_folders"], 100);
    }

    /// `OTHER_CLAUDE_FOLDERS_MAX` is the contract's `DEVICE_REPORT_OTHER_CLAUDE_FOLDERS_MAX`, read from the committed
    /// `/v1` OpenAPI document (`../contracts`, as the drift test in `tests/device_api.rs` reads it).
    #[test]
    fn the_most_other_claude_folders_sent_is_the_contracts_maximum() {
        let document = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../contracts/openapi/device-api-v1.json");
        let text = std::fs::read_to_string(&document)
            .unwrap_or_else(|error| panic!("{}: {error}", document.display()));
        let json: serde_json::Value = serde_json::from_str(&text).unwrap();
        let maximum = &json["components"]["schemas"]["DeviceReportBody"]["properties"]["other_claude_folders"]
            ["maximum"];
        assert_eq!(
            maximum.as_u64(),
            Some(OTHER_CLAUDE_FOLDERS_MAX as u64),
            "{} says {maximum}",
            document.display()
        );
    }

    #[test]
    fn a_personal_device_leaves_the_count_out_whatever_it_is() {
        let laptop = Laptop::signed_in_to(ORG_A);
        let allowed = allowed_a();
        let personal = Kind::Personal {
            allowed_orgs: &allowed,
        };
        let none = build(&laptop, personal, None);
        assert!(sent(&none).get("other_claude_folders").is_none());
        other_folder(&laptop, ".claude-personal");
        other_folder(&laptop, ".claude-work");
        let two = build(&laptop, personal, None);
        let json = sent(&two);
        assert!(json.get("other_claude_folders").is_none(), "{json}");
        assert!(two.notes.is_empty(), "{:?}", two.notes);
    }

    #[test]
    fn an_unlistable_root_sends_the_default_folders_check_alone_with_a_note_naming_the_root() {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: geteuid has no preconditions and can't fail.
        if unsafe { libc::geteuid() } == 0 {
            // Root lists it anyway.
            return;
        }
        // The default folder is another login's (its `.claude.json` is in the root), and `.claude-work` would count
        // too, were the root listed.
        let laptop = Laptop::signed_in_to(ORG_B);
        let routed = laptop.paths.root().join(".claude-personal");
        other_folder(&laptop, ".claude-personal");
        other_folder(&laptop, ".claude-work");
        laptop.route(&routed);
        let root = laptop.paths.root();
        let mode = |bits| std::fs::set_permissions(root, std::fs::Permissions::from_mode(bits));
        // Searchable, so its files can be reached by name, but not readable, so it can't be listed.
        mode(0o100).unwrap();
        let unlisted = build(&laptop, Kind::Company, None);
        // With the default folder routed, its check is 0.
        mode(0o700).unwrap();
        laptop.route(&laptop.paths.claude_dir());
        mode(0o100).unwrap();
        let default_routed = build(&laptop, Kind::Company, None);
        mode(0o700).unwrap();

        assert_eq!(sent(&unlisted)["other_claude_folders"], 1);
        assert_eq!(unlisted.notes.len(), 1, "{:?}", unlisted.notes);
        assert!(
            unlisted.notes[0].contains(&root.display().to_string()),
            "{:?}",
            unlisted.notes
        );
        assert_eq!(sent(&default_routed)["other_claude_folders"], 0);
        assert_eq!(default_routed.notes.len(), 1, "{:?}", default_routed.notes);
    }

    #[test]
    fn sha256_file_hashes_a_temp_file_as_lower_case_hex() {
        let laptop = Laptop::new();
        assert_eq!(sha256_file(&laptop.binary()).unwrap(), ABC_SHA256);
        let big = laptop.dir.path().join("big");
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
            binary: &laptop.dir.path().join("gone"),
            kind: Kind::Company,
        })
        .unwrap_err();
        assert!(error.contains("couldn't hash this binary"), "{error}");
    }

    #[test]
    fn a_device_json_it_cannot_read_builds_no_report_rather_than_the_default_folders_org() {
        // #930 review: the default folder may be another login's, signed in to another org.
        let laptop = Laptop::signed_in_to(ORG_B);
        std::fs::create_dir_all(laptop.paths.state_dir()).unwrap();
        std::fs::write(laptop.paths.device_file(), "not json").unwrap();
        let error = build_report(&Inputs {
            paths: &laptop.paths,
            org_var: None,
            binary: &laptop.binary(),
            kind: Kind::Company,
        })
        .unwrap_err();
        assert!(error.contains("no report goes this round"), "{error}");
        assert!(error.contains("device.json"), "{error}");
    }
}
