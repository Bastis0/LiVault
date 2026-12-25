// Secret store adapter: thin async-safe wrapper around the OS keyring
// (service "LiVault") plus an in-memory backend for tests
// (env LIVAULT_MOCK_KEYRING=1). No secret value ever appears in an error text.
// With the app lock on, the values live in lock.db instead (see lock/mod.rs).

use crate::lock::{self, Keyring};
use keyring::Entry;
use std::sync::Mutex;

const SERVICE: &str = "LiVault";
const MOCK_ENV: &str = "LIVAULT_MOCK_KEYRING";

type MockMap = Mutex<std::collections::HashMap<String, String>>;

static MOCK_STORE: std::sync::OnceLock<MockMap> = std::sync::OnceLock::new();

fn mock_active() -> bool {
    matches!(std::env::var(MOCK_ENV), Ok(v) if v == "1")
}

fn mock_map() -> &'static MockMap {
    MOCK_STORE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn entry_for(key: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, key)
        .map_err(|e| format!("keyring entry not constructable (account {key}): {e}"))
}

fn keyring_unavailable_hint() -> String {
    "keyring not available: is a desktop keyring service running (gnome-keyring, KWallet, GNOME Keyring daemon) and is this app allowed to use it?".to_string()
}

/// The keyring of the system. Only the app lock talks to it directly.
pub struct OsKeyring;

impl Keyring for OsKeyring {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        keyring_get(key)
    }
    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        keyring_set(key, value)
    }
    fn delete(&self, key: &str) -> Result<(), String> {
        keyring_delete(key)
    }
}

/// Reads a secret; Ok(None) when it does not exist.
pub fn get_secret(key: &str) -> Result<Option<String>, String> {
    match lock::global() {
        Some(lock) => lock.get(&OsKeyring, key),
        None => keyring_get(key),
    }
}

/// Writes a secret (creates or overwrites).
pub fn set_secret(key: &str, value: &str) -> Result<(), String> {
    match lock::global() {
        Some(lock) => lock.set(&OsKeyring, key, value),
        None => keyring_set(key, value),
    }
}

/// Deletes a secret; succeeds silently when it does not exist (matches the
/// SecretStore contract in the TS core).
pub fn delete_secret(key: &str) -> Result<(), String> {
    match lock::global() {
        Some(lock) => lock.delete(&OsKeyring, key),
        None => keyring_delete(key),
    }
}

fn keyring_get(key: &str) -> Result<Option<String>, String> {
    if mock_active() {
        let map = mock_map();
        let guard = map
            .lock()
            .map_err(|_| "mock keyring lock poisoned".to_string())?;
        return Ok(guard.get(key).cloned());
    }

    // Android has no keyring store: the Kotlin plugin keeps values in the Keystore.
    #[cfg(target_os = "android")]
    return tauri_plugin_livault_android::secret_get(key);

    #[cfg(not(target_os = "android"))]
    let entry = entry_for(key)?;
    #[cfg(not(target_os = "android"))]
    match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(keyring::Error::PlatformFailure(_) | keyring::Error::NoStorageAccess(_)) => {
            Err(keyring_unavailable_hint())
        }
        Err(e) => Err(format!("keyring read failed: {e}")),
    }
}

fn keyring_set(key: &str, value: &str) -> Result<(), String> {
    if mock_active() {
        let map = mock_map();
        let mut guard = map
            .lock()
            .map_err(|_| "mock keyring lock poisoned".to_string())?;
        guard.insert(key.to_string(), value.to_string());
        return Ok(());
    }

    #[cfg(target_os = "android")]
    return tauri_plugin_livault_android::secret_set(key, value);

    #[cfg(not(target_os = "android"))]
    {
        let entry = entry_for(key)?;
        entry
            .set_password(value)
            .map_err(|e| format!("keyring write failed: {e}"))
    }
}

fn keyring_delete(key: &str) -> Result<(), String> {
    if mock_active() {
        let map = mock_map();
        let mut guard = map
            .lock()
            .map_err(|_| "mock keyring lock poisoned".to_string())?;
        let _ = guard.remove(key);
        return Ok(());
    }

    #[cfg(target_os = "android")]
    return tauri_plugin_livault_android::secret_delete(key);

    #[cfg(not(target_os = "android"))]
    let entry = entry_for(key)?;
    #[cfg(not(target_os = "android"))]
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(keyring::Error::PlatformFailure(_) | keyring::Error::NoStorageAccess(_)) => {
            Err(keyring_unavailable_hint())
        }
        Err(e) => Err(format!("keyring delete failed: {e}")),
    }
}

// ---- Tauri command wrappers ----

/// The page only gets what it needs; database key and backup secrets stay in Rust.
/// A list of allowed names: Windows ignores case, so a list of blocked ones could be bypassed.
fn page_may_use(key: &str) -> Result<(), String> {
    if !matches!(key, "device_token" | "device_name") {
        return Err("this secret is not available to the page".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn secret_get(key: String) -> Result<Option<String>, String> {
    page_may_use(&key)?;
    tauri::async_runtime::spawn_blocking(move || get_secret(&key))
        .await
        .map_err(|e| format!("keyring task failed: {e}"))?
}

#[tauri::command]
pub async fn secret_set(key: String, value: String) -> Result<(), String> {
    page_may_use(&key)?;
    tauri::async_runtime::spawn_blocking(move || set_secret(&key, &value))
        .await
        .map_err(|e| format!("keyring task failed: {e}"))?
}

#[tauri::command]
pub async fn secret_delete(key: String) -> Result<(), String> {
    page_may_use(&key)?;
    tauri::async_runtime::spawn_blocking(move || delete_secret(&key))
        .await
        .map_err(|e| format!("keyring task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn enable_mock() {
        std::env::set_var(MOCK_ENV, "1");
    }

    #[test]
    fn page_cannot_reach_backup_secrets_or_the_database_key() {
        for key in ["device_key", "offsite_passphrase", "offsite_smb", "offsite_webdav", "offsite_device", "Device_Key", "OFFSITE_SMB", "other"] {
            assert!(page_may_use(key).is_err(), "{key}");
        }
        page_may_use("device_token").expect("token");
        page_may_use("device_name").expect("name");
    }

    #[test]
    fn mock_roundtrip_and_delete() {
        enable_mock();
        let key = "mock_test_key_roundtrip";
        assert_eq!(get_secret(key).expect("get missing"), None);
        set_secret(key, "opensesame").expect("set");
        assert_eq!(
            get_secret(key).expect("get present"),
            Some("opensesame".to_string())
        );
        // Overwrite behavior.
        set_secret(key, "second").expect("overwrite");
        assert_eq!(
            get_secret(key).expect("get after overwrite"),
            Some("second".to_string())
        );
        delete_secret(key).expect("delete");
        assert_eq!(get_secret(key).expect("get after delete"), None);
        // Deleting a missing key stays a success.
        delete_secret(key).expect("delete missing");
    }
}
