// lock.db: a small SQLCipher database whose passphrase is the app password. It holds
// every secret of the app while the app lock is on.
//
// SQLCipher accepts any passphrase for an empty file. A file only counts as opened if
// the format mark and the device key are in it.

use rusqlite::{Connection, OpenFlags};
use std::collections::BTreeMap;
use std::path::Path;

const FORMAT: &str = "1";
/// One SQLCipher page; anything shorter cannot be a complete file.
const MIN_BYTES: u64 = 4096;

#[derive(Debug, PartialEq)]
pub enum OpenError {
    WrongPassword,
    Damaged,
}

fn connect(path: &Path, password: &str, flags: OpenFlags) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(path, flags)?;
    conn.pragma_update(None, "key", password)?;
    Ok(conn)
}

/// Writes a new file. `path` must not exist yet. Errors never contain a value.
pub fn create(path: &Path, password: &str, values: &BTreeMap<String, String>) -> Result<(), String> {
    let write = || -> rusqlite::Result<()> {
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE;
        let mut conn = connect(path, password, flags)?;
        let tx = conn.transaction()?;
        tx.execute_batch(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )?;
        tx.execute("INSERT INTO meta (key, value) VALUES ('format', ?1)", [FORMAT])?;
        for (key, value) in values {
            tx.execute("INSERT INTO secrets (key, value) VALUES (?1, ?2)", [key, value])?;
        }
        tx.commit()
    };
    write().map_err(|_| "the lock file could not be written".to_string())
}

pub fn open(path: &Path, password: &str) -> Result<Connection, OpenError> {
    let size = std::fs::metadata(path).map_err(|_| OpenError::Damaged)?.len();
    if size < MIN_BYTES {
        return Err(OpenError::Damaged);
    }
    if password.is_empty() {
        return Err(OpenError::WrongPassword);
    }
    let conn = connect(path, password, OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(|_| OpenError::Damaged)?;
    // A wrong key only shows on the first read.
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get::<_, i64>(0))
        .map_err(|_| OpenError::WrongPassword)?;
    let format: String = conn
        .query_row("SELECT value FROM meta WHERE key = 'format'", [], |r| r.get(0))
        .map_err(|_| OpenError::Damaged)?;
    let has_key = matches!(get(&conn, "device_key"), Ok(Some(_)));
    if format != FORMAT || !has_key {
        return Err(OpenError::Damaged);
    }
    Ok(conn)
}

pub fn get(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    match conn.query_row("SELECT value FROM secrets WHERE key = ?1", [key], |r| r.get(0)) {
        Ok(value) => Ok(Some(value)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(_) => Err("the lock file could not be read".to_string()),
    }
}

pub fn set(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO secrets (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value],
    )
    .map(|_| ())
    .map_err(|_| "the lock file could not be written".to_string())
}

pub fn delete(conn: &Connection, key: &str) -> Result<(), String> {
    conn.execute("DELETE FROM secrets WHERE key = ?1", [key])
        .map(|_| ())
        .map_err(|_| "the lock file could not be written".to_string())
}

pub fn read_all(conn: &Connection) -> Result<BTreeMap<String, String>, String> {
    let read = || -> rusqlite::Result<BTreeMap<String, String>> {
        let mut stmt = conn.prepare("SELECT key, value FROM secrets")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        rows.collect()
    };
    read().map_err(|_| "the lock file could not be read".to_string())
}
