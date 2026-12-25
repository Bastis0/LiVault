// App lock: while it is on, the secrets of the app live in lock.db (see file.rs) instead of
// the keyring, so nothing can be read without the app password. `secrets.rs` routes every
// access through `Lock`; nobody else may touch the keyring.
//
// If lock.db exists, only lock.db counts. Whatever is left in the keyring is ignored and
// removed at the next unlock.
//
// Lock order: first the database connection (StoreState.conn), then `Lock::session`.

pub mod biometric;
pub mod commands;
pub mod file;

use rusqlite::Connection;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

/// Every secret of the app. A new one must be added here, or it stays behind in the keyring.
pub const KEYS: [&str; 7] = [
    "device_key", "device_token", "device_name",
    "offsite_passphrase", "offsite_smb", "offsite_webdav", "offsite_device",
];
pub const MIN_PASSWORD_CHARS: usize = 8;
/// Error text of every secret access while the app is locked.
pub const LOCKED: &str = "app_locked";

pub trait Keyring {
    fn get(&self, key: &str) -> Result<Option<String>, String>;
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
    fn delete(&self, key: &str) -> Result<(), String>;
}

#[derive(Debug, PartialEq)]
pub enum LockError {
    WrongPassword,
    Damaged,
    TooShort,
    Failed(String),
}

impl From<file::OpenError> for LockError {
    fn from(e: file::OpenError) -> Self {
        match e {
            file::OpenError::WrongPassword => LockError::WrongPassword,
            file::OpenError::Damaged => LockError::Damaged,
        }
    }
}

impl From<String> for LockError {
    fn from(e: String) -> Self {
        LockError::Failed(e)
    }
}

pub struct Lock {
    path: PathBuf,
    /// Open lock.db after unlocking. Held during every secret access, also while the lock is
    /// off, so that nothing is written to the keyring in the middle of a move.
    session: Mutex<Option<Connection>>,
}

static LOCK: OnceLock<Lock> = OnceLock::new();

/// Called once at start, before any secret is read.
pub fn init(dir: &Path) {
    let _ = LOCK.set(Lock::new(dir));
}

pub fn global() -> Option<&'static Lock> {
    LOCK.get()
}

impl Lock {
    pub fn new(dir: &Path) -> Self {
        Lock { path: dir.join("lock.db"), session: Mutex::new(None) }
    }

    fn session(&self) -> Result<MutexGuard<'_, Option<Connection>>, String> {
        self.session.lock().map_err(|_| "lock state poisoned".to_string())
    }

    // Asks the file every time: a second running app may have switched the lock on.
    fn enabled(&self, session: &Option<Connection>) -> bool {
        session.is_some() || self.file_exists()
    }

    /// In doubt yes: then nothing is written to or removed from the keyring.
    fn file_exists(&self) -> bool {
        self.path.try_exists().unwrap_or(true)
    }

    pub fn is_enabled(&self) -> Result<bool, String> {
        Ok(self.enabled(&*self.session()?))
    }

    pub fn is_locked(&self) -> Result<bool, String> {
        let session = self.session()?;
        Ok(self.enabled(&session) && session.is_none())
    }

    /// Runs `on_file` with the open lock file or `on_keyring` while the lock is off.
    fn route<T>(
        &self,
        on_file: impl FnOnce(&Connection) -> Result<T, String>,
        on_keyring: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let session = self.session()?;
        match session.as_ref() {
            Some(conn) => on_file(conn),
            None if self.enabled(&session) => Err(LOCKED.to_string()),
            None => on_keyring(),
        }
    }

    pub fn get(&self, keyring: &dyn Keyring, key: &str) -> Result<Option<String>, String> {
        self.route(|conn| file::get(conn, key), || keyring.get(key))
    }

    pub fn set(&self, keyring: &dyn Keyring, key: &str, value: &str) -> Result<(), String> {
        if !KEYS.contains(&key) {
            return Err(format!("unknown secret ({key}), see lock::KEYS"));
        }
        self.route(|conn| file::set(conn, key, value), || keyring.set(key, value))
    }

    pub fn delete(&self, keyring: &dyn Keyring, key: &str) -> Result<(), String> {
        self.route(|conn| file::delete(conn, key), || keyring.delete(key))
    }

    fn staged(&self) -> PathBuf {
        self.path.with_file_name("lock.db.new")
    }

    /// Writes the values to a second file, reads them back and only then puts it in place.
    fn write_verified(&self, password: &str, values: &BTreeMap<String, String>) -> Result<(), LockError> {
        let staged = self.staged();
        remove_with_journal(&staged)?;
        let write = || -> Result<(), LockError> {
            file::create(&staged, password, values)?;
            let conn = file::open(&staged, password)?;
            let same = file::read_all(&conn)? == *values;
            drop(conn);
            if !same {
                return Err(LockError::Failed("the lock file could not be verified".to_string()));
            }
            std::fs::OpenOptions::new()
                .write(true)
                .open(&staged)
                .and_then(|f| f.sync_all())
                .and_then(|()| std::fs::rename(&staged, &self.path))
                .map_err(|e| LockError::Failed(format!("the lock file could not be saved: {}", e.kind())))
        };
        let result = write();
        if result.is_err() {
            let _ = remove_with_journal(&staged);
        } else {
            sync_dir(&self.path);
        }
        result
    }

    /// Moves every secret from the keyring into lock.db. The app stays unlocked.
    pub fn enable(&self, keyring: &dyn Keyring, password: &str) -> Result<(), LockError> {
        check_length(password)?;
        let mut session = self.session()?;
        if self.enabled(&session) {
            return Err(LockError::Failed("the app lock is already on".to_string()));
        }
        let values = read_keyring(keyring)?;
        if !values.contains_key("device_key") {
            return Err(LockError::Failed("the device key is missing".to_string()));
        }
        self.write_verified(password, &values)?;
        let conn = file::open(&self.path, password)?;
        if let Err(e) = clear_keyring(keyring) {
            // A lock with the key still in the keyring would protect nothing: go back.
            if fill_keyring(keyring, &values).is_ok() {
                drop(conn);
                remove_with_journal(&self.path)?;
            } else {
                // The keyring is incomplete now, so the file has to stay.
                *session = Some(conn);
            }
            return Err(LockError::Failed(e));
        }
        *session = Some(conn);
        Ok(())
    }

    /// Moves every secret back into the keyring.
    pub fn disable(&self, keyring: &dyn Keyring, password: &str) -> Result<(), LockError> {
        let mut session = self.session()?;
        let conn = file::open(&self.path, password)?;
        let values = file::read_all(&conn)?;
        if let Err(e) = fill_keyring(keyring, &values) {
            let _ = clear_keyring(keyring);
            return Err(LockError::Failed(e));
        }
        drop(conn);
        // Windows does not delete open files.
        let was_open = session.take().is_some();
        if let Err(e) = remove_with_journal(&self.path) {
            // Never empty the keyring unless the file still holds the values.
            if file::open(&self.path, password).is_ok() {
                let _ = clear_keyring(keyring);
            }
            if was_open {
                *session = file::open(&self.path, password).ok();
            }
            return Err(LockError::Failed(e));
        }
        Ok(())
    }

    /// Checks the password against the file, also while the app is already unlocked.
    pub fn unlock(&self, keyring: &dyn Keyring, password: &str) -> Result<(), LockError> {
        let mut session = self.session()?;
        let conn = file::open(&self.path, password)?;
        if session.is_none() {
            *session = Some(conn);
        }
        // Left over from an interrupted move or an older app version; tried again next time.
        if clear_keyring(keyring).is_err() {
            log::warn!("secrets left in the keyring could not be removed");
        }
        let _ = remove_with_journal(&self.staged());
        Ok(())
    }

    pub fn change_password(&self, old: &str, new: &str) -> Result<(), LockError> {
        check_length(new)?;
        let mut session = self.session()?;
        let conn = file::open(&self.path, old)?;
        let values = file::read_all(&conn)?;
        drop(conn);
        // A new file instead of PRAGMA rekey: it is replaced in one step.
        session.take();
        let written = self.write_verified(new, &values);
        *session = Some(file::open(&self.path, if written.is_ok() { new } else { old })?);
        written
    }

    /// Removes lock.db without the password. The caller has deleted the database before.
    pub fn remove(&self, keyring: &dyn Keyring) -> Result<(), String> {
        let mut session = self.session()?;
        session.take();
        let _ = remove_with_journal(&self.staged());
        clear_keyring(keyring)?;
        remove_with_journal(&self.path)
    }
}

fn check_length(password: &str) -> Result<(), LockError> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Err(LockError::TooShort);
    }
    Ok(())
}

fn read_keyring(keyring: &dyn Keyring) -> Result<BTreeMap<String, String>, String> {
    let mut values = BTreeMap::new();
    for key in KEYS {
        if let Some(value) = keyring.get(key)? {
            values.insert(key.to_string(), value);
        }
    }
    Ok(values)
}

fn fill_keyring(keyring: &dyn Keyring, values: &BTreeMap<String, String>) -> Result<(), String> {
    for (key, value) in values {
        keyring.set(key, value)?;
    }
    for (key, value) in values {
        if keyring.get(key)?.as_ref() != Some(value) {
            return Err(format!("the keyring did not keep a secret ({key})"));
        }
    }
    Ok(())
}

fn clear_keyring(keyring: &dyn Keyring) -> Result<(), String> {
    for key in KEYS {
        keyring.delete(key)?;
    }
    Ok(())
}

/// The file itself goes last: after an error it is still there.
fn remove_with_journal(path: &Path) -> Result<(), String> {
    let mut journal = path.as_os_str().to_owned();
    journal.push("-journal");
    for p in [Path::new(&journal), path] {
        match std::fs::remove_file(p) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                return Err(format!("a lock file could not be removed: {}", e.kind()));
            }
            _ => {}
        }
    }
    Ok(())
}

/// Makes the rename survive a power cut. Windows has no such call.
fn sync_dir(path: &Path) {
    #[cfg(unix)]
    if let Some(dir) = path.parent() {
        let _ = std::fs::File::open(dir).and_then(|d| d.sync_all());
    }
    #[cfg(not(unix))]
    let _ = path;
}

#[cfg(test)]
mod tests;
