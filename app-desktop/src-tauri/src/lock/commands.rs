// Commands of the app lock. The page never gets the password or a secret back.

use super::{biometric, Lock, LockError};
use crate::secrets::OsKeyring;
use crate::store::{with_conn_closed, SharedStoreState};
use serde::Serialize;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};

/// Wrong passwords without waiting time.
const FREE_ATTEMPTS: u32 = 3;
const MAX_WAIT_SECONDS: u64 = 60;

#[derive(Debug, Serialize, PartialEq)]
pub struct Failure {
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seconds: Option<u64>,
    /// Technical detail for `failed`, never with a password or secret.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl Failure {
    pub fn new(code: &'static str) -> Self {
        Failure { code, seconds: None, detail: None }
    }
    pub fn failed(detail: impl Into<String>) -> Self {
        Failure { code: "failed", seconds: None, detail: Some(detail.into()) }
    }
}

impl From<LockError> for Failure {
    fn from(e: LockError) -> Self {
        match e {
            LockError::WrongPassword => Failure::new("wrong_password"),
            LockError::Damaged => Failure::new("damaged"),
            LockError::TooShort => Failure::new("too_short"),
            LockError::Failed(detail) => Failure::failed(detail),
        }
    }
}

pub fn wait_seconds(failures: u32) -> u64 {
    match failures.saturating_sub(FREE_ATTEMPTS) {
        0 => 0,
        n => 1u64.checked_shl(n).unwrap_or(MAX_WAIT_SECONDS).min(MAX_WAIT_SECONDS),
    }
}

/// Counts wrong passwords, whatever they were entered for. A restart begins at zero.
#[derive(Default)]
pub struct Attempts {
    failures: u32,
    blocked_until: Option<Instant>,
}

impl Attempts {
    pub fn check<T>(&mut self, now: Instant, verify: impl FnOnce() -> Result<T, LockError>) -> Result<T, Failure> {
        if let Some(rest) = self.blocked_until.and_then(|until| until.checked_duration_since(now)).filter(|d| !d.is_zero()) {
            return Err(Failure { seconds: Some(rest.as_millis().div_ceil(1000) as u64), ..Failure::new("wait") });
        }
        let result = verify();
        match &result {
            Ok(_) => *self = Attempts::default(),
            Err(LockError::WrongPassword) => {
                self.failures = self.failures.saturating_add(1);
                self.blocked_until = Some(now + Duration::from_secs(wait_seconds(self.failures)));
            }
            Err(_) => {}
        }
        result.map_err(|e| {
            let mut failure = Failure::from(e);
            if failure.code == "wrong_password" {
                failure.seconds = Some(wait_seconds(self.failures)).filter(|s| *s > 0);
            }
            failure
        })
    }
}

static ATTEMPTS: Mutex<Attempts> = Mutex::new(Attempts { failures: 0, blocked_until: None });

pub(super) fn with_password<T>(verify: impl FnOnce(&Lock) -> Result<T, LockError>) -> Result<T, Failure> {
    let lock = lock()?;
    // Held while checking: parallel calls must not get around the waiting time.
    let mut attempts = ATTEMPTS.lock().unwrap_or_else(|p| p.into_inner());
    attempts.check(Instant::now(), || verify(lock))
}

pub(super) fn lock() -> Result<&'static Lock, Failure> {
    super::global().ok_or_else(|| Failure::failed("app lock not initialised"))
}

pub(super) async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, Failure> + Send + 'static,
) -> Result<T, Failure> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| Failure::failed("lock task failed"))?
}

#[derive(Serialize)]
pub struct LockState {
    enabled: bool,
    locked: bool,
    biometric: String,
}

#[tauri::command]
pub async fn lock_state() -> Result<LockState, Failure> {
    blocking(|| {
        let lock = lock()?;
        let enabled = lock.is_enabled().map_err(Failure::failed)?;
        // The page asks at every start and after every change, so this is always up to date.
        biometric::set_privacy(enabled);
        Ok(LockState {
            enabled,
            locked: lock.is_locked().map_err(Failure::failed)?,
            biometric: biometric::status(),
        })
    })
    .await
}

#[tauri::command]
pub async fn lock_enable(password: String) -> Result<(), Failure> {
    blocking(move || {
        // A left-over fingerprint entry would belong to an older password.
        biometric::clear().map_err(Failure::failed)?;
        lock()?.enable(&OsKeyring, &password).map_err(Failure::from)
    })
    .await
}

#[tauri::command]
pub async fn lock_disable(password: String) -> Result<(), Failure> {
    blocking(move || {
        with_password(|lock| lock.disable(&OsKeyring, &password))?;
        biometric::clear().map_err(Failure::failed)
    })
    .await
}

/// Also checks the password while the app is only covered by the lock screen.
#[tauri::command]
pub async fn lock_unlock(password: String) -> Result<(), Failure> {
    blocking(move || with_password(|lock| lock.unlock(&OsKeyring, &password))).await
}

#[tauri::command]
pub async fn lock_change(old: String, new: String) -> Result<(), Failure> {
    blocking(move || {
        with_password(|lock| lock.change_password(&old, &new))?;
        biometric::clear().map_err(Failure::failed)
    })
    .await
}

fn biometric_failure(e: String) -> Failure {
    for (mark, code) in [
        ("biometric:cancelled", "cancelled"),
        ("biometric:invalidated", "invalidated"),
        ("biometric:lockout", "finger_lockout"),
    ] {
        if e.contains(mark) {
            return Failure::new(code);
        }
    }
    Failure::failed(e)
}

#[tauri::command]
pub async fn lock_biometric_enable(password: String) -> Result<(), Failure> {
    blocking(move || {
        with_password(|lock| lock.unlock(&OsKeyring, &password))?;
        biometric::store(&password).map_err(biometric_failure)
    })
    .await
}

#[tauri::command]
pub async fn lock_biometric_disable() -> Result<(), Failure> {
    blocking(|| biometric::clear().map_err(Failure::failed)).await
}

/// The password stays in here; the page only learns whether it worked.
#[tauri::command]
pub async fn lock_unlock_biometric() -> Result<(), Failure> {
    blocking(|| {
        let password = biometric::load().map_err(biometric_failure)?;
        match lock()?.unlock(&OsKeyring, &password) {
            // Stored for an older password: useless from now on.
            Err(LockError::WrongPassword) => {
                let _ = biometric::clear();
                Err(Failure::new("invalidated"))
            }
            other => other.map_err(Failure::from),
        }
    })
    .await
}

/// Deletes the database first: if this stops halfway, the lock still guards what is left.
fn reset_files(vault: &Path, lock: &Lock, keyring: &dyn super::Keyring) -> Result<(), String> {
    if !lock.is_enabled()? {
        return Err("the app lock is off".to_string());
    }
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let mut name = vault.as_os_str().to_owned();
        name.push(suffix);
        match std::fs::remove_file(Path::new(&name)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                return Err(format!("the database could not be removed: {}", e.kind()));
            }
            _ => {}
        }
    }
    lock.remove(keyring)
}

/// Forgotten password: everything on this device is deleted, the app starts empty.
#[tauri::command]
pub async fn lock_reset(app: AppHandle, state: State<'_, SharedStoreState>) -> Result<(), Failure> {
    let state = state.inner().clone();
    blocking(move || {
        let vault = app
            .path()
            .app_data_dir()
            .map_err(|_| Failure::failed("app data directory unavailable"))?
            .join("vault.db");
        let _busy = crate::offsite::commands::reserve().map_err(|e| Failure::failed(e.message))?;
        let _blocked = crate::offsite::commands::block_vault();
        let lock = lock()?;
        with_conn_closed(&state, || reset_files(&vault, lock, &OsKeyring)).map_err(Failure::failed)?;
        *ATTEMPTS.lock().unwrap_or_else(|p| p.into_inner()) = Attempts::default();
        biometric::clear().map_err(Failure::failed)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lock::Keyring;
    use std::collections::BTreeMap;

    struct Empty;
    impl Keyring for Empty {
        fn get(&self, _: &str) -> Result<Option<String>, String> {
            Ok(None)
        }
        fn set(&self, _: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn delete(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn waiting_time_grows_and_is_capped() {
        let waits: Vec<u64> = (0..12).map(wait_seconds).collect();
        assert_eq!(waits, [0, 0, 0, 0, 2, 4, 8, 16, 32, 60, 60, 60]);
        assert_eq!(wait_seconds(u32::MAX), 60);
    }

    #[test]
    fn waiting_blocks_even_the_right_password() {
        let mut attempts = Attempts::default();
        let start = Instant::now();
        let wrong = || Err::<(), _>(LockError::WrongPassword);
        for _ in 0..3 {
            assert_eq!(attempts.check(start, wrong), Err(Failure::new("wrong_password")));
        }
        assert_eq!(attempts.check(start, wrong).unwrap_err().seconds, Some(2));
        let mut asked = false;
        let failure = attempts.check(start + Duration::from_millis(500), || { asked = true; Ok(()) }).unwrap_err();
        assert_eq!((failure.code, failure.seconds, asked), ("wait", Some(2), false));
        // Other failures are no guesses.
        let later = start + Duration::from_secs(2);
        assert_eq!(attempts.check(later, || Err::<(), _>(LockError::Damaged)), Err(Failure::new("damaged")));
        attempts.check(later, || Ok(())).expect("after the waiting time");
        assert_eq!(attempts.check(later, wrong), Err(Failure::new("wrong_password")));
    }

    #[test]
    fn fingerprint_errors_are_told_apart() {
        let code = |text: &str| biometric_failure(text.to_string()).code;
        assert_eq!(code("biometric:cancelled"), "cancelled");
        assert_eq!(code("InvokeRejected: biometric:invalidated"), "invalidated");
        assert_eq!(code("biometric:lockout"), "finger_lockout");
        assert_eq!(code("biometric prompt failed: 7"), "failed");
    }

    #[test]
    fn reset_removes_vault_then_lock() {
        let d = tempfile::tempdir().expect("tempdir");
        let vault = d.path().join("vault.db");
        let lock = Lock::new(d.path());
        std::fs::write(&vault, b"v").unwrap();
        // Only with an active lock: otherwise one call from the page could empty the app.
        reset_files(&vault, &lock, &Empty).expect_err("lock is off");
        assert!(vault.exists());

        let values = BTreeMap::from([("device_key".to_string(), "k".to_string())]);
        crate::lock::file::create(&d.path().join("lock.db"), "ein Kennwort", &values).unwrap();
        for name in ["vault.db-wal", "vault.db-shm"] {
            std::fs::write(d.path().join(name), b"v").unwrap();
        }
        reset_files(&vault, &lock, &Empty).expect("reset");
        assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 0);
        assert!(!lock.is_enabled().unwrap());
    }

    #[test]
    fn a_vault_that_stays_keeps_the_lock() {
        let d = tempfile::tempdir().expect("tempdir");
        // A folder cannot be removed like a file.
        std::fs::create_dir(d.path().join("vault.db")).unwrap();
        std::fs::write(d.path().join("lock.db"), b"x").unwrap();
        reset_files(&d.path().join("vault.db"), &Lock::new(d.path()), &Empty).expect_err("vault stays");
        assert!(d.path().join("lock.db").exists());
    }

    #[test]
    fn errors_never_contain_the_password() {
        let d = tempfile::tempdir().expect("tempdir");
        let secret = "streng geheimes Kennwort";
        let lock = Lock::new(&d.path().join("fehlt"));
        for e in [
            lock.enable(&Empty, secret).unwrap_err(),
            lock.unlock(&Empty, secret).unwrap_err(),
            lock.disable(&Empty, secret).unwrap_err(),
            lock.change_password(secret, secret).unwrap_err(),
        ] {
            let text = serde_json::to_string(&Failure::from(e)).unwrap();
            assert!(!text.contains(secret), "{text}");
        }
    }
}
