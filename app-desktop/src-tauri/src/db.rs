// Database open logic for the encrypted local vault.
// The device key lives in the OS keyring (service "LiVault", account "device_key");
// it is passed to SQLCipher via PRAGMA key and never logged, wrapped into panic
// text or returned to the caller in any form.

use base64::Engine;
use rand::rngs::OsRng;
use rand::TryRngCore;
use tauri::{AppHandle, Manager};

use crate::secrets;

const DB_FILE_NAME: &str = "vault.db";
const DEVICE_KEY_SECRET: &str = "device_key";

/// Opens (or creates) the encrypted vault database in the app data directory.
/// Must be called before any other SQL use; the key is applied on this very
/// connection only.
pub fn open_store_db(app: &AppHandle) -> Result<rusqlite::Connection, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data directory unavailable: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("app data directory unusable: {e}"))?;
    let path = dir.join(DB_FILE_NAME);

    let key_hex = load_or_create_device_key_hex(&path)?;
    let conn = open_encrypted_at(&path, &key_hex)?;
    Ok(conn)
}

/// Opens a SQLCipher database at `path` with `key_hex` as a raw key string and
/// applies the pragmas from the design. Exposes no key material in error text.
pub fn open_encrypted_at(
    path: &std::path::Path,
    key_hex: &str,
) -> Result<rusqlite::Connection, String> {
    let conn =
        rusqlite::Connection::open(path).map_err(|e| format!("database file not openable: {e}"))?;

    // The key pragma must run before any other statement.
    let key_pragma = format!("PRAGMA key = \"x'{key_hex}'\";");
    if let Err(_e) = conn.execute_batch(&key_pragma) {
        // Curated message: never echo the pragma text.
        return Err("encrypted database: key application failed".to_string());
    }
    // Cipher settings before the first page is read from disk.
    if let Err(_e) = conn.execute_batch("PRAGMA cipher_page_size = 4096;") {
        return Err("encrypted database: cipher configuration failed".to_string());
    }

    // The key error only surfaces on the first real query; probe deliberately.
    // WAL comes afterwards because it reads the database and would fail on a
    // wrong key before the actual check.
    let probe = "SELECT count(*) FROM sqlite_master";
    let ok = match conn.prepare(probe) {
        Ok(mut stmt) => stmt.query_row([], |row| row.get::<_, i64>(0)).is_ok(),
        Err(_) => false,
    };
    if !ok {
        return Err(
            "encrypted database: decryption failed (wrong or missing device key, or damaged file)"
                .to_string(),
        );
    }

    if let Err(_e) = conn.execute_batch("PRAGMA journal_mode = WAL;") {
        return Err("encrypted database: journal mode setting failed".to_string());
    }

    Ok(conn)
}

/// Reads the 32-byte device key; generates and stores it on first start only. With a
/// database in place a new key could never open it. Hex for the raw-key pragma.
pub fn load_or_create_device_key_hex(vault: &std::path::Path) -> Result<String, String> {
    let stored = secrets::get_secret(DEVICE_KEY_SECRET)?;
    let has_vault = std::fs::metadata(vault).is_ok_and(|m| m.len() > 0);

    let key_bytes = match stored {
        Some(raw) => base64_decode_32(&raw)?,
        None if has_vault => {
            return Err("encrypted database: the device key is missing".to_string());
        }
        None => {
            let mut buf = [0u8; 32];
            OsRng
                .try_fill_bytes(&mut buf)
                .map_err(|e| format!("random key generation failed: {e}"))?;
            let encoded = base64::engine::general_purpose::STANDARD.encode(buf);
            secrets::set_secret(DEVICE_KEY_SECRET, &encoded)?;
            buf
        }
    };

    Ok(bytes_to_hex(&key_bytes))
}

fn base64_decode_32(encoded: &str) -> Result<[u8; 32], String> {
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .map_err(|_| "device key in keyring is not valid base64".to_string())?;
    let out = decoded
        .try_into()
        .map_err(|_| "device key in keyring has unexpected length".to_string())?;
    Ok(out)
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(char::from_digit((b >> 4) as u32, 16).unwrap_or('0'));
        out.push(char::from_digit((b & 0xF) as u32, 16).unwrap_or('0'));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrong_key_opens_nothing() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("probe.db");
        let key_a = "a5c3e1d7b9f24680a5c3e1d7b9f24680a5c3e1d7b9f24680a5c3e1d7b9f24680";
        let key_b = "0f11223344556677889900aabbccddeeff11223344556677889900aabbccddee";

        // Create an encrypted database, then fail to open it with another key.
        {
            let conn = open_encrypted_at(&path, key_a).expect("open with correct key");
            conn.execute("CREATE TABLE t (v INTEGER)", [])
                .expect("create table");
            conn.execute("INSERT INTO t (v) VALUES (42)", [])
                .expect("insert");
        }
        let err = open_encrypted_at(&path, key_b).expect_err("wrong key must fail");
        assert!(
            err.contains("decryption failed"),
            "unexpected message: {err}"
        );
        // The key must not leak into the message.
        assert!(!err.contains(key_a));
        assert!(!err.contains(key_b));
    }

    #[test]
    fn fresh_file_opens_with_any_key() {
        // A brand-new file is created encrypted with whatever key is handed in.
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("fresh.db");
        let key = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
        let conn = open_encrypted_at(&path, key).expect("open fresh file");
        let n: i64 = conn
            .query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get(0))
            .expect("probe");
        let _ = n;
    }

    #[test]
    fn missing_key_with_existing_vault_is_an_error() {
        std::env::set_var("LIVAULT_MOCK_KEYRING", "1");
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("vault.db");
        std::fs::write(&path, b"something").expect("write");
        assert_eq!(secrets::get_secret(DEVICE_KEY_SECRET).expect("read"), None);
        load_or_create_device_key_hex(&path).expect_err("no key for an existing vault");
        assert_eq!(secrets::get_secret(DEVICE_KEY_SECRET).expect("read"), None);
    }

    #[test]
    fn hex_roundtrip() {
        let bytes = [0x00u8, 0xFF, 0x10];
        assert_eq!(bytes_to_hex(&bytes), "00ff10");
    }
}
