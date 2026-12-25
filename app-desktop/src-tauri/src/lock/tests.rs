use super::*;
use std::cell::{Cell, RefCell};

const PASSWORD: &str = "Kenn'wort \"ä\" 1";

/// Keyring in memory whose calls fail from number `fail_from` on, `fail_count` times.
#[derive(Default)]
struct Fake {
    map: RefCell<BTreeMap<String, String>>,
    calls: Cell<usize>,
    fail_from: Cell<Option<(usize, usize)>>,
}

impl Fake {
    fn filled() -> Self {
        let fake = Fake::default();
        for key in KEYS {
            fake.map.borrow_mut().insert(key.to_string(), format!("Wert von {key}"));
        }
        fake
    }
    fn step(&self) -> Result<(), String> {
        let n = self.calls.replace(self.calls.get() + 1);
        match self.fail_from.get() {
            Some((from, count)) if n >= from && n - from < count => Err("keyring gone".to_string()),
            _ => Ok(()),
        }
    }
    fn fail(&self, from: usize, count: usize) {
        self.calls.set(0);
        self.fail_from.set(Some((from, count)));
    }
    fn heal(&self) {
        self.fail_from.set(None);
    }
}

impl Keyring for Fake {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        self.step()?;
        Ok(self.map.borrow().get(key).cloned())
    }
    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        self.step()?;
        self.map.borrow_mut().insert(key.to_string(), value.to_string());
        Ok(())
    }
    fn delete(&self, key: &str) -> Result<(), String> {
        self.step()?;
        self.map.borrow_mut().remove(key);
        Ok(())
    }
}

fn dir() -> tempfile::TempDir {
    tempfile::tempdir().expect("tempdir")
}

#[test]
fn enable_moves_every_secret() {
    let d = dir();
    let keyring = Fake::filled();
    let lock = Lock::new(d.path());
    assert!(!lock.is_enabled().unwrap());
    lock.enable(&keyring, PASSWORD).expect("enable");
    assert!(keyring.map.borrow().is_empty());
    assert!(lock.is_enabled().unwrap() && !lock.is_locked().unwrap());

    // Next start of the app.
    drop(lock); // Windows does not delete a file that is still open.
    let lock = Lock::new(d.path());
    assert!(lock.is_locked().unwrap());
    assert_eq!(lock.get(&keyring, "device_key"), Err(LOCKED.to_string()));
    assert_eq!(lock.set(&keyring, "device_token", "x"), Err(LOCKED.to_string()));
    assert_eq!(lock.unlock(&keyring, "falsches Kennwort"), Err(LockError::WrongPassword));
    assert!(lock.is_locked().unwrap());
    lock.unlock(&keyring, PASSWORD).expect("unlock");
    for key in KEYS {
        assert_eq!(lock.get(&keyring, key).unwrap(), Some(format!("Wert von {key}")));
    }
    lock.set(&keyring, "device_token", "neu").unwrap();
    lock.delete(&keyring, "offsite_smb").unwrap();
    assert!(keyring.map.borrow().is_empty(), "nothing goes to the keyring while the lock is on");
    // The mask checks the password of the open session.
    assert_eq!(lock.unlock(&keyring, "falsches Kennwort"), Err(LockError::WrongPassword));
    assert!(!lock.is_locked().unwrap());

    assert_eq!(lock.disable(&keyring, "falsches Kennwort"), Err(LockError::WrongPassword));
    lock.disable(&keyring, PASSWORD).expect("disable");
    assert!(!lock.is_enabled().unwrap());
    assert_eq!(keyring.map.borrow().get("device_token").unwrap(), "neu");
    assert_eq!(keyring.map.borrow().len(), KEYS.len() - 1);
    assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 0);
}

#[test]
fn wrong_password_and_damaged_files_never_open() {
    let d = dir();
    let keyring = Fake::default();
    let path = d.path().join("lock.db");
    for content in [vec![], vec![7u8; 100]] {
        std::fs::write(&path, content).unwrap();
        let lock = Lock::new(d.path());
        assert!(lock.is_locked().unwrap());
        assert_eq!(lock.unlock(&keyring, PASSWORD), Err(LockError::Damaged));
        assert_eq!(lock.get(&keyring, "device_key"), Err(LOCKED.to_string()));
    }
    std::fs::write(&path, vec![7u8; 8192]).unwrap();
    assert_eq!(Lock::new(d.path()).unlock(&keyring, PASSWORD), Err(LockError::WrongPassword));

    // Right password, but not (completely) our file.
    std::fs::remove_file(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    conn.pragma_update(None, "key", PASSWORD).unwrap();
    conn.execute_batch("CREATE TABLE t (v)").unwrap();
    drop(conn);
    assert_eq!(Lock::new(d.path()).unlock(&keyring, PASSWORD), Err(LockError::Damaged));
    std::fs::remove_file(&path).unwrap();
    file::create(&path, PASSWORD, &BTreeMap::from([("device_token".to_string(), "t".to_string())])).unwrap();
    assert_eq!(Lock::new(d.path()).unlock(&keyring, PASSWORD), Err(LockError::Damaged));
}

/// Lets the keyring fail at every possible step, until a run gets through without reaching it.
fn interrupt_everywhere(enabled_first: bool, count: usize) {
    let key = Some("Wert von device_key".to_string());
    for step in 0.. {
        let d = dir();
        let keyring = Fake::filled();
        let lock = Lock::new(d.path());
        if enabled_first {
            lock.enable(&keyring, PASSWORD).unwrap();
        }
        keyring.fail(step, count);
        let result = if enabled_first { lock.disable(&keyring, PASSWORD) } else { lock.enable(&keyring, PASSWORD) };
        let reached = keyring.calls.get() > step;
        keyring.heal();
        assert_eq!(result.is_err(), reached, "step {step}");

        // The running app and the next start both reach the unchanged key.
        assert_eq!(lock.get(&keyring, "device_key").unwrap(), key, "running, step {step}");
        let next = Lock::new(d.path());
        if next.is_enabled().unwrap() {
            next.unlock(&keyring, PASSWORD).expect("unlock");
            assert!(keyring.map.borrow().is_empty(), "leftovers are removed, step {step}");
        }
        for k in KEYS {
            assert_eq!(next.get(&keyring, k).unwrap(), Some(format!("Wert von {k}")), "{k}, step {step}");
        }
        if !reached {
            assert!(step >= 2 * KEYS.len(), "every secret was read and written");
            return;
        }
    }
}

// Four tests, so that they run side by side.
#[test]
fn enable_with_one_failure_keeps_the_key() {
    interrupt_everywhere(false, 1);
}
#[test]
fn enable_with_a_lost_keyring_keeps_the_key() {
    interrupt_everywhere(false, usize::MAX);
}
#[test]
fn disable_with_one_failure_keeps_the_key() {
    interrupt_everywhere(true, 1);
}
#[test]
fn disable_with_a_lost_keyring_keeps_the_key() {
    interrupt_everywhere(true, usize::MAX);
}

#[test]
fn an_unfinished_new_file_changes_nothing() {
    let d = dir();
    let keyring = Fake::filled();
    std::fs::write(d.path().join("lock.db.new"), b"halb").unwrap();
    let lock = Lock::new(d.path());
    assert!(!lock.is_enabled().unwrap());
    lock.enable(&keyring, PASSWORD).expect("enable");
    std::fs::write(d.path().join("lock.db.new"), b"halb").unwrap();
    let lock = Lock::new(d.path());
    lock.unlock(&keyring, PASSWORD).expect("unlock");
    assert!(!d.path().join("lock.db.new").exists());
}

#[test]
fn change_password() {
    let d = dir();
    let keyring = Fake::filled();
    let lock = Lock::new(d.path());
    lock.enable(&keyring, PASSWORD).unwrap();
    assert_eq!(lock.change_password("falsches Kennwort", "neues Kennwort"), Err(LockError::WrongPassword));
    assert_eq!(lock.change_password(PASSWORD, "kurz"), Err(LockError::TooShort));
    lock.change_password(PASSWORD, "neues Kennwort").expect("change");
    assert_eq!(lock.get(&keyring, "device_token").unwrap(), Some("Wert von device_token".to_string()));
    lock.set(&keyring, "device_token", "danach").unwrap();
    let lock = Lock::new(d.path());
    assert_eq!(lock.unlock(&keyring, PASSWORD), Err(LockError::WrongPassword));
    lock.unlock(&keyring, "neues Kennwort").expect("unlock");
    assert_eq!(lock.get(&keyring, "device_token").unwrap(), Some("danach".to_string()));
}

#[test]
fn enable_needs_a_long_password_and_a_device_key() {
    let d = dir();
    let lock = Lock::new(d.path());
    assert_eq!(lock.enable(&Fake::filled(), "sieben7"), Err(LockError::TooShort));
    assert!(matches!(lock.enable(&Fake::default(), PASSWORD), Err(LockError::Failed(_))));
    assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 0);
}

#[test]
fn a_file_that_cannot_be_removed_never_costs_the_key() {
    let d = dir();
    let keyring = Fake::filled();
    let lock = Lock::new(d.path());
    lock.enable(&keyring, PASSWORD).unwrap();
    // A folder cannot be removed like a file, so removing the journal fails.
    std::fs::create_dir(d.path().join("lock.db-journal")).unwrap();
    assert!(remove_with_journal(&d.path().join("lock.db")).is_err());
    assert!(d.path().join("lock.db").exists(), "lock.db goes last");

    // Opening needs the journal name as well, so take the password check as given.
    let _ = lock.disable(&keyring, PASSWORD);
    std::fs::remove_dir(d.path().join("lock.db-journal")).unwrap();
    let next = Lock::new(d.path());
    if next.is_enabled().unwrap() {
        next.unlock(&keyring, PASSWORD).expect("unlock");
    }
    assert_eq!(next.get(&keyring, "device_key").unwrap(), Some("Wert von device_key".to_string()));
}

#[test]
fn an_unlisted_secret_is_refused() {
    let d = dir();
    let lock = Lock::new(d.path());
    lock.set(&Fake::default(), "neues_geheimnis", "x").expect_err("must be added to KEYS");
}
