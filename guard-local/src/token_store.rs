//! Where the Device token lives: the OS keyring (the Secret Service on Linux, the login Keychain on macOS), behind
//! one interface, with a fake for unit tests. One entry per Warden: service `guard-local`, user the Warden URL.
//!
//! keyring-core is blocking, and the Secret Service store starts its own runtime, so it's called from no async
//! runtime (docs/research/guard-local.md, recommendation 8): `login` and `service uninstall` run without one.

use std::sync::{Arc, Mutex};

use keyring_core::{CredentialStore, Entry, Error};

use crate::origin::Origin;

/// The keyring entry's service; its user is the Warden URL.
pub const KEYRING_SERVICE: &str = "guard-local";

/// Each `Err` is a sentence for the person: what failed. Never the token.
pub trait TokenStore {
    /// `Ok` when the keyring answers a read of `warden`'s entry, whether or not it holds one.
    fn check(&self, warden: &Origin) -> Result<(), String>;
    /// Keeps `token` as `warden`'s entry, replacing the one there.
    fn save(&self, warden: &Origin, token: &str) -> Result<(), String>;
    /// Deletes `warden`'s entry; `Ok` when there's none.
    fn delete(&self, warden: &Origin) -> Result<(), String>;
    /// `warden`'s token, or `None` when the keyring holds no entry for it.
    fn load(&self, warden: &Origin) -> Result<Option<String>, String>;
    /// `load`, without ever asking the person: a locked entry is an `Err`, where `load` would raise an unlock prompt
    /// (`guard-local hook` runs on every Claude Code event).
    fn load_without_prompt(&self, warden: &Origin) -> Result<Option<String>, String>;
}

/// What `load_without_prompt` says when the entry is locked.
pub const LOCKED: &str = "the keyring is locked, and Guard Local doesn't ask to unlock it here";

/// What the person runs to delete `warden`'s entry by hand, when Guard Local couldn't.
pub fn delete_by_hand(warden: &Origin) -> String {
    if cfg!(target_os = "macos") {
        format!(
            "open Keychain Access and delete the login keychain's `{KEYRING_SERVICE}` item for {warden}, or run \
             `security delete-generic-password -s {KEYRING_SERVICE} -a {warden}`"
        )
    } else {
        format!("run `secret-tool clear service {KEYRING_SERVICE} username {warden}`")
    }
}

/// What the person runs to delete every Guard Local entry by hand, when Guard Local can't tell which Warden's it is.
pub fn delete_any_by_hand() -> String {
    if cfg!(target_os = "macos") {
        format!(
            "open Keychain Access and delete the login keychain's `{KEYRING_SERVICE}` items, or run \
             `security delete-generic-password -s {KEYRING_SERVICE}` until it finds none"
        )
    } else {
        format!("run `secret-tool clear service {KEYRING_SERVICE}`")
    }
}

/// The OS keyring. Its store is opened on first use, so a command that never reaches it never asks for it. Only an
/// opened store is kept: the running service asks again next round when the keyring didn't answer (it may be locked
/// until the person signs in).
#[derive(Default)]
pub struct Keyring {
    store: Mutex<Option<Arc<CredentialStore>>>,
}

impl Keyring {
    pub fn new() -> Keyring {
        Keyring::default()
    }

    fn entry(&self, warden: &Origin) -> Result<Entry, String> {
        let store = {
            let mut kept = self
                .store
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match kept.as_ref() {
                Some(store) => Arc::clone(store),
                None => Arc::clone(kept.insert(open_store()?)),
            }
        };
        Entry::new_in_store(&store, KEYRING_SERVICE, warden.as_str())
            .map_err(|error| describe(&error))
    }
}

#[cfg(target_os = "macos")]
fn open_store() -> Result<Arc<CredentialStore>, String> {
    let store: Arc<CredentialStore> =
        apple_native_keyring_store::keychain::Store::new().map_err(|error| describe(&error))?;
    Ok(store)
}

#[cfg(target_os = "linux")]
fn open_store() -> Result<Arc<CredentialStore>, String> {
    let store: Arc<CredentialStore> =
        zbus_secret_service_keyring_store::Store::new().map_err(|error| describe(&error))?;
    Ok(store)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn open_store() -> Result<Arc<CredentialStore>, String> {
    Err("Guard Local keeps its token only in the Linux or macOS keyring".to_owned())
}

/// The keyring's error, as a sentence. A secret it read back is never in it: `BadEncoding` and `BadDataFormat` carry
/// the entry's bytes, so they're named, not shown.
fn describe(error: &Error) -> String {
    match error {
        Error::BadEncoding(_) | Error::BadDataFormat(..) => {
            "the keyring's entry isn't in a form Guard Local reads".to_owned()
        }
        other => other.to_string(),
    }
}

impl TokenStore for Keyring {
    fn check(&self, warden: &Origin) -> Result<(), String> {
        match self.entry(warden)?.get_password() {
            Ok(_) | Err(Error::NoEntry | Error::BadEncoding(_) | Error::BadDataFormat(..)) => {
                Ok(())
            }
            Err(error) => Err(describe(&error)),
        }
    }

    fn save(&self, warden: &Origin, token: &str) -> Result<(), String> {
        self.entry(warden)?
            .set_password(token)
            .map_err(|error| describe(&error))
    }

    fn delete(&self, warden: &Origin) -> Result<(), String> {
        match self.entry(warden)?.delete_credential() {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            Err(error) => Err(describe(&error)),
        }
    }

    fn load(&self, warden: &Origin) -> Result<Option<String>, String> {
        match self.entry(warden)?.get_password() {
            Ok(token) => Ok(Some(token)),
            Err(Error::NoEntry) => Ok(None),
            Err(error) => Err(describe(&error)),
        }
    }

    /// The Secret Service store unlocks a locked match before it reads it (zbus-secret-service-keyring-store 1.0.1,
    /// `Service::find_matching_items` calls `SecretService::unlock_all`, which runs the unlock prompt), so on Linux
    /// the entry is found with secret-service itself, and a locked one is left alone.
    #[cfg(target_os = "linux")]
    fn load_without_prompt(&self, warden: &Origin) -> Result<Option<String>, String> {
        use secret_service::EncryptionType;
        use secret_service::blocking::SecretService;
        let failed = |error: secret_service::Error| error.to_string();
        let service = SecretService::connect(EncryptionType::Dh).map_err(failed)?;
        // The attributes the store gives an entry with no target (`Specifier::search_attributes`).
        let attributes = std::collections::HashMap::from([
            ("service", KEYRING_SERVICE),
            ("username", warden.as_str()),
        ]);
        let found = service.search_items(attributes).map_err(failed)?;
        match (found.unlocked.as_slice(), found.locked.len()) {
            ([], 0) => Ok(None),
            ([item], 0) => {
                let secret = item.get_secret().map_err(failed)?;
                String::from_utf8(secret)
                    .map(Some)
                    .map_err(|_| "the keyring's entry isn't in a form Guard Local reads".to_owned())
            }
            ([], 1) => Err(LOCKED.to_owned()),
            _ => Err(format!(
                "the keyring holds more than one `{KEYRING_SERVICE}` entry for {warden}"
            )),
        }
    }

    /// The Keychain shows its unlock or allow-access dialog unless user interaction is turned off for the read.
    #[cfg(target_os = "macos")]
    fn load_without_prompt(&self, warden: &Origin) -> Result<Option<String>, String> {
        use security_framework::os::macos::keychain::SecKeychain;
        let _no_prompt =
            SecKeychain::disable_user_interaction().map_err(|error| error.to_string())?;
        self.load(warden)
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    fn load_without_prompt(&self, warden: &Origin) -> Result<Option<String>, String> {
        self.load(warden)
    }
}

#[cfg(test)]
pub mod fake {
    use std::collections::BTreeMap;

    use super::*;

    /// The keyring as a map from (service, user) to the token. With `no_answer` set, every call fails with it; with
    /// `write_error` set, only `save` does. With `locked` set, `load` stands for a read the person unlocked at a
    /// prompt, and `load_without_prompt` fails.
    #[derive(Default)]
    pub struct FakeKeyring {
        pub no_answer: Option<String>,
        pub write_error: Option<String>,
        pub locked: bool,
        pub entries: Mutex<BTreeMap<(String, String), String>>,
        pub calls: Mutex<Vec<&'static str>>,
    }

    impl FakeKeyring {
        pub fn new() -> FakeKeyring {
            FakeKeyring::default()
        }

        pub fn not_answering(reason: &str) -> FakeKeyring {
            FakeKeyring {
                no_answer: Some(reason.to_owned()),
                ..FakeKeyring::new()
            }
        }

        pub fn failing_to_write(reason: &str) -> FakeKeyring {
            FakeKeyring {
                write_error: Some(reason.to_owned()),
                ..FakeKeyring::new()
            }
        }

        /// The token kept for `warden`, under the `guard-local` service.
        pub fn token(&self, warden: &str) -> Option<String> {
            self.entries
                .lock()
                .unwrap()
                .get(&(KEYRING_SERVICE.to_owned(), warden.to_owned()))
                .cloned()
        }

        pub fn calls(&self) -> Vec<&'static str> {
            self.calls.lock().unwrap().clone()
        }

        fn call(&self, name: &'static str) -> Result<(), String> {
            self.calls.lock().unwrap().push(name);
            self.no_answer.clone().map_or(Ok(()), Err)
        }

        fn key(warden: &Origin) -> (String, String) {
            (KEYRING_SERVICE.to_owned(), warden.as_str().to_owned())
        }
    }

    impl TokenStore for FakeKeyring {
        fn check(&self, _warden: &Origin) -> Result<(), String> {
            self.call("check")
        }

        fn save(&self, warden: &Origin, token: &str) -> Result<(), String> {
            self.call("save")?;
            if let Some(error) = &self.write_error {
                return Err(error.clone());
            }
            self.entries
                .lock()
                .unwrap()
                .insert(FakeKeyring::key(warden), token.to_owned());
            Ok(())
        }

        fn delete(&self, warden: &Origin) -> Result<(), String> {
            self.call("delete")?;
            self.entries
                .lock()
                .unwrap()
                .remove(&FakeKeyring::key(warden));
            Ok(())
        }

        fn load(&self, warden: &Origin) -> Result<Option<String>, String> {
            self.call("load")?;
            Ok(self.entry(warden))
        }

        fn load_without_prompt(&self, warden: &Origin) -> Result<Option<String>, String> {
            self.call("load_without_prompt")?;
            if self.locked {
                return Err(LOCKED.to_owned());
            }
            Ok(self.entry(warden))
        }
    }

    impl FakeKeyring {
        fn entry(&self, warden: &Origin) -> Option<String> {
            self.entries
                .lock()
                .unwrap()
                .get(&FakeKeyring::key(warden))
                .cloned()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::origin::parse_origin;

    #[test]
    fn a_secret_the_keyring_read_back_is_never_in_its_error() {
        let token = "wdt_secret_token".as_bytes().to_vec();
        for error in [
            Error::BadEncoding(token.clone()),
            Error::BadDataFormat(token, "bad".into()),
        ] {
            let said = describe(&error);
            assert!(!said.contains("wdt_secret_token"), "{said}");
            assert!(!said.contains("119"), "{said}"); // the bytes as numbers: 'w' is 119
        }
    }

    #[test]
    fn the_by_hand_step_names_the_service_and_the_warden_url() {
        let warden = parse_origin("https://warden.test").unwrap();
        let step = delete_by_hand(&warden);
        assert!(step.contains(KEYRING_SERVICE), "{step}");
        assert!(step.contains("https://warden.test"), "{step}");
    }

    #[test]
    fn the_fake_loads_what_was_saved_for_that_warden_only() {
        let keyring = fake::FakeKeyring::new();
        let warden = parse_origin("https://warden.test").unwrap();
        let other = parse_origin("https://other.test").unwrap();
        assert_eq!(keyring.load(&warden), Ok(None));
        keyring.save(&warden, "wdt_one").unwrap();
        assert_eq!(keyring.load(&warden), Ok(Some("wdt_one".to_owned())));
        assert_eq!(keyring.load(&other), Ok(None));
        assert_eq!(keyring.calls(), ["load", "save", "load", "load"]);
    }

    #[test]
    fn the_fake_that_does_not_answer_loads_nothing() {
        let keyring = fake::FakeKeyring::not_answering("no Secret Service");
        let warden = parse_origin("https://warden.test").unwrap();
        assert_eq!(keyring.load(&warden), Err("no Secret Service".to_owned()));
    }

    #[test]
    fn the_by_hand_step_for_any_warden_names_the_service() {
        let step = delete_any_by_hand();
        assert!(step.contains(KEYRING_SERVICE), "{step}");
    }
}
