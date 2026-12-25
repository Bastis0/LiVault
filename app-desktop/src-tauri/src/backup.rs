// Backup export/restore for the standalone variants. The export target is an
// ordinary SQLCipher database whose key is the user's passphrase (a text
// passphrase for PRAGMA key/ATTACH KEY); the restore builds a new database with
// the app's own tables, takes over only the values from the file (which stays
// untouched) and swaps it onto the vault database after the live
// connection has been closed. Passphrases and key material never appear in
// error texts or logs.

use crate::db;
use crate::secrets;
use rand::rngs::OsRng;
use rand::TryRngCore;
use rusqlite::Connection;
use serde::Serialize;
use std::path::Path;
use tauri::Manager;

pub const BACKUP_FORMAT_KEY: &str = "backup_format";
pub const BACKUP_FORMAT_VALUE: &str = "1";
pub const MIN_PASSPHRASE_LEN: usize = 8;

// ---- Core helpers ----

/// Wraps a plain string into a single-quoted SQL literal; every single quote
/// in the input is doubled. Used for PRAGMA key/rekey and ATTACH KEY literals.
fn sql_quote(raw: &str) -> String {
    format!("'{}'", raw.replace('\'', "''"))
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(char::from_digit((b >> 4) as u32, 16).unwrap_or('0'));
        out.push(char::from_digit((b & 0xF) as u32, 16).unwrap_or('0'));
    }
    out
}

/// 32 random hex characters (16 bytes from the OS RNG), used as the
/// pre-restore backup passphrase. Returned to the UI exactly once.
fn random_hex_passphrase() -> Result<String, String> {
    let mut buf = [0u8; 16];
    OsRng
        .try_fill_bytes(&mut buf)
        .map_err(|e| format!("random passphrase generation failed: {e}"))?;
    Ok(bytes_to_hex(&buf))
}

/// Current UTC time as RFC3339 (seconds resolution), recorded as
/// `last_backup_at` in the vault's sync_state.
pub fn rfc3339_now() -> String {
    use time::format_description::well_known::Rfc3339;
    time::OffsetDateTime::now_utc()
        .replace_nanosecond(0)
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH)
        .format(&Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string())
}

/// Compact timestamp for backup file names: `YYYYMMDD-HHMMSS` (UTC).
fn timestamp_compact_utc() -> String {
    let now = time::OffsetDateTime::now_utc();
    format!(
        "{}{:02}{:02}-{:02}{:02}{:02}",
        now.year(),
        u8::from(now.month()),
        now.day() as u8,
        now.hour(),
        now.minute(),
        now.second(),
    )
}

/// `path` with an appended suffix (`vault.db-wal`, `...bak-restore`).
fn with_suffix(path: &Path, suffix: &str) -> std::path::PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    std::path::PathBuf::from(os)
}

/// Deletes the file and its SQLite sidecar files (best effort, missing files
/// are fine). Used so a fresh target is always attached and so no stale WAL
/// frames survive a file swap.
fn remove_db_and_sidecars(path: &Path) {
    let _ = std::fs::remove_file(path);
    let _ = std::fs::remove_file(with_suffix(path, "-wal"));
    let _ = std::fs::remove_file(with_suffix(path, "-shm"));
}

// ---- Interfaces (Task 1 brief) ----

#[derive(Debug, Clone, Serialize)]
pub struct BackupInfo {
    pub format: Option<String>,
    pub entries: i64,
    pub attachments: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct RestoreOutcome {
    pub pre_backup_path: Option<String>,
    pub pre_backup_passphrase: Option<String>,
}

/// Opens a SQLCipher database whose key is a text `passphrase`, with the
/// cipher pragmas from the design. Exposes neither the passphrase nor database
/// details in error text ("wrong passphrase or not a LiVault backup").
pub fn open_with_passphrase(
    path: &std::path::Path,
    passphrase: &str,
) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("backup file not openable: {e}"))?;

    // The key pragma must run before any other statement; a text passphrase
    // goes into a single-quoted literal (quotes doubled).
    let key_pragma = format!(
        "PRAGMA key = {}; PRAGMA cipher_page_size = 4096;",
        sql_quote(passphrase)
    );
    if let Err(_e) = conn.execute_batch(&key_pragma) {
        // Curated message: never echo the pragma text.
        return Err("wrong passphrase or not a LiVault backup".to_string());
    }

    // The key error only surfaces on the first real query; probe deliberately.
    let probe = "SELECT count(*) FROM sqlite_master";
    let ok = match conn.prepare(probe) {
        Ok(mut stmt) => stmt.query_row([], |row| row.get::<_, i64>(0)).is_ok(),
        Err(_) => false,
    };
    if !ok {
        return Err("wrong passphrase or not a LiVault backup".to_string());
    }

    if let Err(_e) = conn.execute_batch("PRAGMA journal_mode = WAL;") {
        return Err("wrong passphrase or not a LiVault backup".to_string());
    }

    Ok(conn)
}

/// Reads the backup marker and entry/attachment counts from an open backup
/// connection. Missing tables count as absent/0.
fn read_backup_info(conn: &Connection) -> Result<BackupInfo, String> {
    let sql_err = |e: rusqlite::Error| format!("sql error: {e}");
    let table_exists = |name: &str| -> Result<bool, String> {
        Ok(
            conn.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                [name],
                |r| r.get::<_, i64>(0),
            )
            .map_err(sql_err)?
                > 0,
        )
    };
    let count_rows = |name: &str| -> Result<i64, String> {
        if table_exists(name)? {
            conn.query_row(&format!("SELECT count(*) FROM {name}"), [], |r| r.get(0))
                .map_err(sql_err)
        } else {
            Ok(0)
        }
    };

    let format = if table_exists("sync_state")? {
        match conn.query_row(
            "SELECT value FROM sync_state WHERE key = ?1",
            [BACKUP_FORMAT_KEY],
            |r| r.get::<_, String>(0),
        ) {
            Ok(v) => Some(v),
            Err(rusqlite::Error::QueryReturnedNoRows) => None,
            Err(e) => return Err(sql_err(e)),
        }
    } else {
        None
    };

    Ok(BackupInfo {
        format,
        entries: count_rows("licenses")?,
        attachments: count_rows("attachments")?,
    })
}

/// Opens a backup file, reads the format marker and counts, and rejects the
/// whole call (Err) when the marker is missing or of an unknown value.
pub fn validate_backup(
    path: &std::path::Path,
    passphrase: &str,
) -> Result<BackupInfo, String> {
    let conn = open_with_passphrase(path, passphrase)?;
    check_schema(&conn)?;
    let info = read_backup_info(&conn)?;
    drop(conn);

    match info.format.as_deref() {
        Some(value) if value == BACKUP_FORMAT_VALUE => Ok(info),
        _ => Err("not a LiVault backup or unsupported backup format".to_string()),
    }
}

/// An entry that was never on a server. The marks survive edits and a
/// disconnect, so synced data stays recognisable. Also applies to entries that
/// were created here and uploaded later.
const OWN_LICENSE: &str = "server_id IS NULL AND base_revision = 0 AND deleted = 0";

/// Settings that may travel in a backup. Everything else stays behind.
const EXPORTED_SETTINGS: &str = "'design', 'auto_sync_minutes', 'last_backup_at'";

/// The tables of the app. SQL text from a file or database is never executed.
const SCHEMA: &str = include_str!("schema.sql");
const TABLES: [&str; 5] = ["schema_version", "licenses", "attachments", "conflicts", "sync_state"];

/// First hurdle, for a clear message; a restore takes nothing but values from the file anyway.
/// A backup only contains the tables of the app and their index. Everything else is refused
/// before anything is written: a trigger, also a disguised one, could undo the clean-up of a
/// restore and would stay active in the vault. SQLite goes by the statement in `sql`, so the
/// statement is what counts here, not the type or name next to it.
fn check_schema(conn: &Connection) -> Result<(), String> {
    let foreign = || "not a LiVault backup or unsupported backup format".to_string();
    let mut stmt = conn
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master")
        .map_err(|_| foreign())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?))
        })
        .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|_| foreign())?;
    let known = rows.iter().all(|(kind, name, table, sql)| match (kind.as_str(), sql.as_deref()) {
        ("table", Some("CREATE TABLE sqlite_sequence(name,seq)")) => name == "sqlite_sequence",
        ("table", Some(sql)) => {
            name == table
                && TABLES.contains(&name.as_str())
                && sql
                    .strip_prefix("CREATE TABLE ")
                    .and_then(|rest| rest.strip_prefix(name.as_str()))
                    .is_some_and(|rest| rest.trim_start().starts_with('(') && !rest.contains(';'))
        }
        // Created by SQLite itself for a primary key.
        ("index", None) => name.starts_with("sqlite_autoindex_") && TABLES.contains(&table.as_str()),
        ("index", Some(sql)) => {
            name == "idx_attachments_license"
                && sql == "CREATE INDEX idx_attachments_license ON attachments (license_uuid)"
        }
        _ => false,
    });
    if known { Ok(()) } else { Err(foreign()) }
}

/// Copies the columns that both sides have. NOT INDEXED: an index of a foreign file does not
/// have to match its table.
fn copy_values(conn: &Connection, from: &str, to: &str, table: &str, filter: &str) -> rusqlite::Result<()> {
    let columns: Vec<String> = conn
        .prepare(
            "SELECT t.name FROM pragma_table_info(?1, ?2) t
             WHERE t.name IN (SELECT name FROM pragma_table_info(?1, ?3)) ORDER BY t.cid",
        )?
        .query_map([table, to, from], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    if columns.is_empty() {
        return Ok(());
    }
    let columns = columns.join(", ");
    conn.execute_batch(&format!(
        "INSERT INTO {to}.{table} ({columns}) SELECT {columns} FROM {from}.{table} NOT INDEXED WHERE {filter};"
    ))
}

/// Builds the new vault next to the old one: own tables, only the values from the file.
fn build_vault(
    target: &Path,
    device_key_hex: &str,
    source: &Path,
    passphrase: &str,
    kept: &[(String, String)],
) -> Result<(), String> {
    let failed = |e: rusqlite::Error| format!("backup could not be taken over: {e}");
    let conn = db::open_encrypted_at(target, device_key_hex)?;
    conn.execute_batch(SCHEMA).map_err(failed)?;
    conn.execute_batch(&format!(
        "PRAGMA trusted_schema = OFF; ATTACH DATABASE {} AS restored KEY {};",
        sql_quote(&source.to_string_lossy()),
        sql_quote(passphrase)
    ))
    // Curated message: never echo the statement.
    .map_err(|_| "backup could not be opened".to_string())?;
    let tx = conn.unchecked_transaction().map_err(failed)?;
    for table in TABLES {
        // Neither the server connection nor anything about this device comes from a file.
        let filter = if table == "sync_state" { format!("key IN ({EXPORTED_SETTINGS})") } else { "true".to_string() };
        copy_values(&tx, "restored", "main", table, &filter).map_err(failed)?;
    }
    for (key, value) in kept {
        tx.execute("INSERT OR REPLACE INTO main.sync_state (key, value) VALUES (?1, ?2)", [key, value])
            .map_err(failed)?;
    }
    tx.commit().map_err(failed)?;
    conn.execute_batch("DETACH DATABASE restored;").map_err(failed)?;
    // Fold the changes into the file before the swap.
    if let Err(e) = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);") {
        log::warn!("backup checkpoint failed: {e}");
    }
    Ok(())
}

/// Settings that belong to this device and not to its data; a restore keeps them.
const DEVICE_SETTINGS: &str = "'lock_after_minutes', 'lock_offered'";

/// Missing or damaged vault: nothing to keep, that must not block a restore.
fn device_settings(vault_path: &Path, device_key_hex: &str) -> Vec<(String, String)> {
    let read = || -> Option<Vec<(String, String)>> {
        if !vault_path.exists() {
            return None;
        }
        let conn = db::open_encrypted_at(vault_path, device_key_hex).ok()?;
        let sql = format!("SELECT key, value FROM sync_state WHERE key IN ({DEVICE_SETTINGS}) AND value IS NOT NULL");
        let mut stmt = conn.prepare(&sql).ok()?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).ok()?;
        rows.collect::<rusqlite::Result<_>>().ok()
    };
    read().unwrap_or_default()
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool, String> {
    conn.query_row(
        "SELECT count(*) FROM main.sqlite_master WHERE type = 'table' AND name = ?1",
        [name],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n > 0)
    .map_err(|e| format!("sql error: {e}"))
}

/// Number of own entries and of entries that came from or went to a server.
pub fn own_entries(conn: &Connection) -> Result<(i64, i64), String> {
    if !table_exists(conn, "licenses")? {
        return Ok((0, 0));
    }
    conn.query_row(
        &format!(
            "SELECT count(*) FILTER (WHERE {OWN_LICENSE}),
                    count(*) FILTER (WHERE deleted = 0 AND NOT ({OWN_LICENSE}))
             FROM main.licenses"
        ),
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .map_err(|e| format!("sql error: {e}"))
}

/// With a server its data must not leave the device through a backup.
pub fn ensure_standalone(conn: &Connection) -> Result<(), String> {
    if !table_exists(conn, "sync_state")? {
        return Ok(());
    }
    let connected: i64 = conn
        .query_row(
            "SELECT count(*) FROM main.sync_state WHERE key = 'server_url' AND trim(coalesce(value, '')) <> ''",
            [],
            |r| r.get(0),
        )
        .map_err(|e| format!("sql error: {e}"))?;
    if connected > 0 {
        return Err("backup not available while connected to a server".to_string());
    }
    Ok(())
}

/// Fills the attached, empty database `backup` with what may be backed up.
/// An allowlist: copying everything and deleting afterwards would leave server
/// data in free pages, and a table added later would be exported unnoticed.
fn copy_own_data(main: &Connection, format_value: &str) -> Result<(), String> {
    let failed = |e: rusqlite::Error| format!("backup export failed: {e}");
    main.execute_batch(&SCHEMA.replace("main.", "backup.")).map_err(failed)?;
    let mut present = Vec::new();
    for table in TABLES {
        if table_exists(main, table)? {
            present.push(table);
        }
    }
    let has = |table: &str| present.contains(&table);

    if has("schema_version") {
        copy_values(main, "main", "backup", "schema_version", "true").map_err(failed)?;
    }
    if has("licenses") {
        copy_values(main, "main", "backup", "licenses", OWN_LICENSE).map_err(failed)?;
    }
    if has("licenses") && has("attachments") {
        let own = format!(
            "base_revision = 0 AND deleted = 0
             AND license_uuid IN (SELECT uuid FROM main.licenses WHERE {OWN_LICENSE})"
        );
        copy_values(main, "main", "backup", "attachments", &own).map_err(failed)?;
    }
    if has("sync_state") {
        copy_values(main, "main", "backup", "sync_state", &format!("key IN ({EXPORTED_SETTINGS})")).map_err(failed)?;
    }
    main.execute(
        "INSERT OR REPLACE INTO backup.sync_state (key, value) VALUES (?1, ?2)",
        rusqlite::params![BACKUP_FORMAT_KEY, format_value],
    )
    .map_err(failed)?;
    Ok(())
}

/// Writes the own entries into a fresh SQLCipher file keyed with the text
/// `passphrase` and adds the format marker to its sync_state. Refused while a
/// server is connected. On any error the target file is removed again, so a
/// failed export never leaves a half-written file behind.
pub fn export_to(
    main: &Connection,
    target: &std::path::Path,
    passphrase: &str,
    format_value: &str,
) -> Result<(), String> {
    ensure_standalone(main)?;
    // A pre-existing target (or its sidecars) would be attached as a foreign
    // database; the caller has confirmed overwriting, so replace it cleanly.
    remove_db_and_sidecars(target);

    let attach = format!(
        "ATTACH DATABASE {} AS backup KEY {};",
        sql_quote(&target.to_string_lossy()),
        sql_quote(passphrase)
    );
    let result = (|| -> Result<(), String> {
        main.execute_batch(&attach)
            .map_err(|e| format!("backup target not writable: {e}"))?;
        // One transaction: the export must be a single state of the vault.
        main.execute_batch("BEGIN;")
            .map_err(|e| format!("backup export failed: {e}"))?;
        copy_own_data(main, format_value)?;
        main.execute_batch("COMMIT;")
            .map_err(|e| format!("backup export failed: {e}"))?;
        main.execute_batch("DETACH DATABASE backup;")
            .map_err(|e| format!("backup export failed: {e}"))?;
        Ok(())
    })();

    match result {
        Ok(()) => Ok(()),
        Err(e) => {
            // No half-written file: detach (may already have failed) and wipe.
            if !main.is_autocommit() {
                let _ = main.execute_batch("ROLLBACK;");
            }
            let _ = main.execute_batch("DETACH DATABASE backup;");
            remove_db_and_sidecars(target);
            log::warn!("export to backup file failed: {e}");
            Err(e)
        }
    }
}

/// Restore core. Validates first (nothing is touched while that fails), then
/// optionally exports the current vault as a pre-restore backup (a failure is
/// only logged — the restore continues), builds a new database with the device
/// key from a temporary COPY of the backup file (the original stays untouched:
/// it remains the user's backup until they delete it themselves) and
/// finally runs the close-and-swap gate on the store state: with the
/// connection mutex held, the live connection is closed and the file is
/// swapped onto the vault database, so no concurrent store command can lazily
/// reopen the old file in between.
pub fn restore_core(
    app: Option<&tauri::AppHandle>,
    passphrase: &str,
    source_path: &std::path::Path,
    vault_path: &std::path::Path,
    device_key_hex: &str,
    pre_backup: bool,
    state: &crate::store::SharedStoreState,
) -> Result<RestoreOutcome, String> {
    // 1) Validation: on failure the vault and the store connection are
    //    untouched.
    validate_backup(source_path, passphrase)?;

    let mut outcome = RestoreOutcome::default();

    // 2) Optional pre-restore backup of the current vault. The vault may be
    //    missing (fresh install) or damaged: log and continue, the restore
    //    itself is the more important operation.
    if pre_backup && vault_path.exists() {
        match try_pre_backup(app, vault_path, device_key_hex) {
            Ok((path, phrase)) => {
                outcome.pre_backup_path = Some(path);
                outcome.pre_backup_passphrase = Some(phrase);
            }
            Err(e) => log::warn!("pre-restore backup failed: {e}"),
        }
    }

    // 3) Build the new vault from a COPY of the backup file: SQLite may write to a file it
    //    opens, and the original has to stay the user's backup.
    let copy_path = with_suffix(source_path, ".copy");
    let work_path = with_suffix(source_path, ".work");
    let kept = device_settings(vault_path, device_key_hex);
    // A stale file (from an interrupted run) must not keep its sidecars: the
    // fresh one would be read together with old frames.
    remove_db_and_sidecars(&copy_path);
    remove_db_and_sidecars(&work_path);
    let prepared = std::fs::copy(source_path, &copy_path)
        .map_err(|e| format!("backup work copy failed: {e}"))
        // Again on the copy: the source could have been replaced since the validation.
        .and_then(|_| validate_backup(&copy_path, passphrase))
        .and_then(|_| build_vault(&work_path, device_key_hex, &copy_path, passphrase, &kept));
    remove_db_and_sidecars(&copy_path);
    if let Err(e) = prepared {
        // The source is untouched; only the work files are disposed of.
        remove_db_and_sidecars(&work_path);
        return Err(e);
    }

    // 4+5) Close the live store connection and swap the new file
    //      onto the vault database — one atomic gate (`with_conn_closed`):
    //      conn = None first, the whole file exchange while the connection
    //      mutex is held, lazy reopen against the restored file afterwards.
    //      The swap carries a roll-back path over the previous vault.
    let bak = with_suffix(vault_path, ".bak-restore");
    let had_vault = vault_path.exists();
    let swap = crate::store::with_conn_closed(state, || {
        if had_vault {
            std::fs::rename(vault_path, &bak)
                .map_err(|e| format!("previous vault could not be moved aside: {e}"))?;
        }
        // The restored vault brings its own journal state; stale sidecars of the
        // previous vault would corrupt the new one.
        let _ = std::fs::remove_file(with_suffix(vault_path, "-wal"));
        let _ = std::fs::remove_file(with_suffix(vault_path, "-shm"));
        match std::fs::copy(&work_path, vault_path) {
            Ok(_) => {
                let _ = std::fs::remove_file(&bak);
            }
            Err(e) => {
                let _ = std::fs::remove_file(vault_path);
                if had_vault && std::fs::rename(&bak, vault_path).is_err() {
                    // Both failed: the .bak copy is still on disk for manual work.
                    log::warn!("previous vault could not be moved back: {}", bak.to_string_lossy());
                }
                return Err(format!("restored vault could not be written: {e}"));
            }
        }
        Ok(())
    });
    // The work copy (and its sidecars) is consumed either way; the original
    // backup file stays exactly as it is.
    remove_db_and_sidecars(&work_path);
    swap?;

    // 6) The restored copy must not keep the predecessor session's token.
    if let Err(e) = secrets::delete_secret("device_token") {
        log::warn!("device token could not be cleared: {e}");
    }

    // 7)
    Ok(outcome)
}

/// Refuses a restore while a server is connected. A missing or damaged vault
/// must not block it, that is when a restore is needed most.
fn ensure_restore_allowed(vault_path: &Path, device_key_hex: &str) -> Result<(), String> {
    if !vault_path.exists() {
        return Ok(());
    }
    match db::open_encrypted_at(vault_path, device_key_hex) {
        Ok(conn) => ensure_standalone(&conn),
        Err(_) => Ok(()),
    }
}

/// Pre-restore backup: exports the existing vault (device key) under a random
/// one-time passphrase into `livault-backup-vorher-YYYYMMDD-HHMMSS.db`.
/// Desktop: into the Downloads directory (never overwriting an existing file,
/// thanks to the counter suffix). Android: staged into the app cache and then
/// handed to the user's SAF document picker. Returns (path or SAF Uri,
/// passphrase).
#[cfg(not(target_os = "android"))]
fn try_pre_backup(
    app: Option<&tauri::AppHandle>,
    vault_path: &std::path::Path,
    device_key_hex: &str,
) -> Result<(String, String), String> {
    let _ = app;
    // Downloads, not the vault's app directory: the file is for the user.
    let dir = crate::fs::downloads_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("download directory unusable: {e}"))?;
    let conn = db::open_encrypted_at(vault_path, device_key_hex)?;
    let passphrase = random_hex_passphrase()?;
    let name = format!("livault-backup-vorher-{}.db", timestamp_compact_utc());
    // An existing file is never replaced: the name gets a counter suffix.
    let target = crate::fs::unique_path(&dir, &name);
    let result = export_to(&conn, &target, &passphrase, BACKUP_FORMAT_VALUE);
    drop(conn);
    result?;
    Ok((target.to_string_lossy().into_owned(), passphrase))
}

/// Pre-restore backup on Android: exports the existing vault into a staged
/// file in the app cache and streams that into a user-picked SAF document
/// (the same route as backup_export). Returns (document Uri, passphrase).
#[cfg(target_os = "android")]
fn try_pre_backup(
    app: Option<&tauri::AppHandle>,
    vault_path: &std::path::Path,
    device_key_hex: &str,
) -> Result<(String, String), String> {
    let app = app.ok_or_else(|| "app handle unavailable".to_string())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("app cache directory unavailable: {e}"))?;
    let conn = db::open_encrypted_at(vault_path, device_key_hex)?;
    let passphrase = random_hex_passphrase()?;
    let display_name = format!("livault-backup-vorher-{}.db", timestamp_compact_utc());
    let staged = cache_dir.join(&display_name);
    let result = export_to(&conn, &staged, &passphrase, BACKUP_FORMAT_VALUE);
    drop(conn);
    result?;
    // The staged copy is consumed; do not leave the exported file in the cache.
    let uri = tauri_plugin_livault_android::export_document(
        &display_name,
        &staged.to_string_lossy(),
    );
    remove_db_and_sidecars(&staged);
    uri.map(|uri| (uri, passphrase))
}

// ---- Tauri command wrappers (thin; the core carries the logic) ----

/// Opens a backup file and reports format + entry/attachment counts; a wrong
/// passphrase or an unknown format ends in a curated error.
#[tauri::command]
pub async fn backup_info(
    app: tauri::AppHandle,
    passphrase: String,
    source_path: String,
) -> Result<BackupInfo, String> {
    let _ = &app;
    tauri::async_runtime::spawn_blocking(move || {
        validate_backup(std::path::Path::new(&source_path), &passphrase)
    })
    .await
    .map_err(|e| format!("backup task failed: {e}"))?
}

/// "Save as" dialog for the backup file (Downloads as start directory, with an
/// explicit overwrite question for existing files). None = cancelled dialog.
#[tauri::command]
pub async fn backup_pick_save_target(
    app: tauri::AppHandle,
    filename: String,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    {
        let _ = &app;
        // No system dialog on Android: the suggested display name is handed
        // straight back, so the UI passes it on as `target_path` to
        // backup_export, where the SAF picker (CREATE_DOCUMENT) does the real
        // "save as".
        return Ok(Some(crate::fs::sanitize_filename(&filename)?));
    }
    #[cfg(not(target_os = "android"))]
    {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
        let name = crate::fs::sanitize_filename(&filename)?;
        let start_dir = crate::fs::downloads_dir().ok().filter(|d| d.is_dir());
        // The dialog blocks until it is closed: keep it off the async workers.
        tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
            let mut dialog = app.dialog().file().set_file_name(&name);
            if let Some(dir) = start_dir {
                dialog = dialog.set_directory(dir);
            }
            let Some(chosen) = dialog.blocking_save_file() else {
                return Ok(None);
            };
            let path = chosen
                .into_path()
                .map_err(|e| format!("invalid path: {e}"))?;
            // Not every platform's dialog asks before replacing a file.
            if path.exists() {
                let file = path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let overwrite = app
                    .dialog()
                    .message(format!(
                        "Die Datei \"{file}\" existiert bereits. Überschreiben?"
                    ))
                    .title("Datei überschreiben?")
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        "Überschreiben".into(),
                        "Abbrechen".into(),
                    ))
                    .blocking_show();
                if !overwrite {
                    return Ok(None);
                }
            }
            Ok(Some(path.to_string_lossy().into_owned()))
        })
        .await
        .map_err(|e| format!("dialog failed: {e}"))?
    }
}

/// File picker for the backup to restore (Downloads as start directory).
/// None = cancelled dialog.
#[tauri::command]
pub async fn backup_pick_source(app: tauri::AppHandle) -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    {
        let _ = &app;
        // System document picker via SAF; the chosen file is copied into the
        // app cache directory and handed back as a plain path for
        // backup_restore. Blocking like the desktop dialogs: keep it off the
        // async workers.
        tauri::async_runtime::spawn_blocking(tauri_plugin_livault_android::open_document)
            .await
            .map_err(|e| format!("restore picker failed: {e}"))?
            .map(Some)
    }
    #[cfg(not(target_os = "android"))]
    {
        use tauri_plugin_dialog::DialogExt;
        let start_dir = crate::fs::downloads_dir().ok().filter(|d| d.is_dir());
        tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
            let mut dialog = app.dialog().file();
            if let Some(dir) = start_dir {
                dialog = dialog.set_directory(dir);
            }
            let Some(chosen) = dialog.blocking_pick_file() else {
                return Ok(None);
            };
            let path = chosen
                .into_path()
                .map_err(|e| format!("invalid path: {e}"))?;
            Ok(Some(path.to_string_lossy().into_owned()))
        })
        .await
        .map_err(|e| format!("dialog failed: {e}"))?
    }
}

/// Exports the vault database (read through a second, short-lived connection
/// with the device key, leaving the live one untouched) and records the
/// `last_backup_at` marker afterwards. Android: the file is written into the
/// app cache and then streamed into the user-chosen SAF document.
#[tauri::command]
pub async fn backup_export(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::store::SharedStoreState>,
    passphrase: String,
    target_path: String,
) -> Result<String, String> {
    if passphrase.len() < MIN_PASSPHRASE_LEN {
        return Err("Passphrase needs at least 8 characters".to_string());
    }
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data directory unavailable: {e}"))?;
    let vault_path = data_dir.join("vault.db");

    #[cfg(target_os = "android")]
    {
        // `target_path` carries the display name (per ledger ruling): the
        // Android pick command has no system dialog and hands the suggested
        // name back, so it re-arrives here as target_path.
        let display_name = crate::fs::sanitize_filename(&target_path)?;
        let state = state.inner().clone();
        let app_handle = app.clone();
        let written = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
            // The SQLCipher export happens locally; the SAF document route
            // copies the written file out afterwards.
            let cache_dir = app_handle
                .path()
                .app_cache_dir()
                .map_err(|e| format!("app cache directory unavailable: {e}"))?;
            let staged = cache_dir.join("livault-backup-export.db");
            let device_key = db::load_or_create_device_key_hex(&vault_path)?;
            let conn = db::open_encrypted_at(&vault_path, &device_key)?;
            let result = export_to(&conn, &staged, &passphrase, BACKUP_FORMAT_VALUE);
            drop(conn);
            result?;
            // The user picks where the document is created; a cancelled picker
            // resolves as an error (unlike desktop, where the pick command
            // knows about cancellation beforehand).
            let uri = tauri_plugin_livault_android::export_document(
                &display_name,
                &staged.to_string_lossy(),
            );
            // The staged copy is consumed; do not leave the exported file in
            // the cache.
            remove_db_and_sidecars(&staged);
            uri
        })
        .await
        .map_err(|e| format!("backup task failed: {e}"))??;
        record_last_backup(&app, &state);
        Ok(written)
    }
    #[cfg(not(target_os = "android"))]
    {
        let state = state.inner().clone();
        let target = std::path::PathBuf::from(&target_path);
        let written = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
            let device_key = db::load_or_create_device_key_hex(&vault_path)?;
            let conn = db::open_encrypted_at(&vault_path, &device_key)?;
            let result = export_to(&conn, &target, &passphrase, BACKUP_FORMAT_VALUE);
            drop(conn);
            result?;
            Ok(target.to_string_lossy().into_owned())
        })
        .await
        .map_err(|e| format!("backup task failed: {e}"))??;

        record_last_backup(&app, &state);
        Ok(written)
    }
}

/// Writes the `last_backup_at` marker onto the live store connection (opened
/// lazily, like with_conn in store.rs does). A failure is logged, not fatal:
/// the export itself has already succeeded at that point.
fn record_last_backup(app: &tauri::AppHandle, state: &crate::store::SharedStoreState) {
    let result = (|| -> Result<(), String> {
        let mut guard = state
            .conn
            .lock()
            .map_err(|_| "store connection lock poisoned".to_string())?;
        if guard.is_none() {
            *guard = Some(db::open_store_db(app)?);
        }
        crate::store::exec_on(
            guard.as_ref().expect("connection present"),
            "INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, ?)",
            vec![
                crate::store::SqlValueDto::Text("last_backup_at".to_string()),
                crate::store::SqlValueDto::Text(rfc3339_now()),
            ],
        )?;
        Ok(())
    })();
    if let Err(e) = result {
        log::warn!("last_backup_at could not be recorded: {e}");
    }
}

/// Restores a backup file: validates first, optionally pre-backs up, builds a new vault
/// with the device key, leaves the sync context of the backup behind and swaps the
/// file onto the vault inside the store's close-and-swap gate (connection
/// closed first, file exchange, then lazy reopen on the next store command).
#[tauri::command]
pub async fn backup_restore(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::store::SharedStoreState>,
    passphrase: String,
    source_path: String,
    pre_backup: bool,
) -> Result<RestoreOutcome, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<RestoreOutcome, String> {
        let data_dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data directory unavailable: {e}"))?;
        let vault_path = data_dir.join("vault.db");
        let device_key = db::load_or_create_device_key_hex(&vault_path)?;
        // No NAS copy may read or write the database while it is replaced.
        let _busy = crate::offsite::commands::reserve().map_err(|e| e.message)?;
        let _blocked = crate::offsite::commands::block_vault();
        ensure_restore_allowed(&vault_path, &device_key)?;
        restore_core(
            Some(&app),
            &passphrase,
            std::path::Path::new(&source_path),
            &vault_path,
            &device_key,
            pre_backup,
            &state,
        )
    })
    .await
    .map_err(|e| format!("restore task failed: {e}"))?
}

// ---- Tests ----

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_encrypted_at;
    use crate::store::SharedStoreState;

    // Fixture device keys (64 hex characters, never part of messages).
    const KEY_A: &str = "a5c3e1d7b9f24680a5c3e1d7b9f24680a5c3e1d7b9f24680a5c3e1d7b9f24680";
    const KEY_B: &str = "0f11223344556677889900aabbccddeeff11223344556677889900aabbccddee";

    const PASSPHRASE: &str = "korr'ekt & \"sicher\" – ok"; // exercises SQL quoting
    const WRONG_PASSPHRASE: &str = "wrong-passphrase";

    /// Marks the keyring mock active (no OS keyring inside the tests).
    fn enable_mock_keyring() {
        std::env::set_var("LIVAULT_MOCK_KEYRING", "1");
    }

    /// An encrypted vault with a row in each table and sync context present.
    fn make_vault(path: &std::path::Path) {
        let conn = open_encrypted_at(path, KEY_A).expect("open fixture vault");
        conn.execute_batch(SCHEMA).expect("schema");
        conn.execute_batch(
            "INSERT INTO licenses (uuid, description) VALUES ('u-1', 'L1');
             INSERT INTO attachments (license_uuid, original_name) VALUES ('u-1', 'a.pdf');",
        )
        .expect("fixture schema");
        drop(conn);
    }

    /// Fills the server/backup context rows that a restore must remove (or
    /// keep, for the markers' cases).
    fn fill_sync_context(path: &std::path::Path, with_backup_format: bool) {
        let conn = open_encrypted_at(path, KEY_A).expect("reopen fixture vault");
        conn.execute_batch(
            "INSERT INTO sync_state (key, value) VALUES
               ('server_url', 'https://example.invalid'),
               ('device_id', 'd-1'),
               ('user_id', 'u-1'),
               ('cursor', 'c-1'),
               ('last_sync_at', '2026-01-01T00:00:00Z'),
               ('last_backup_at', '2026-11-01T00:00:00Z'),
               ('auto_sync_minutes', '30');",
        )
        .expect("sync context rows");
        if with_backup_format {
            conn.execute(
                "INSERT INTO sync_state (key, value) VALUES (?1, ?2)",
                rusqlite::params![BACKUP_FORMAT_KEY, BACKUP_FORMAT_VALUE],
            )
            .expect("marker row");
        }
        drop(conn);
    }

    /// Places an open connection into the store's connection slot.
    fn fill_store_slot(state: &SharedStoreState, path: &std::path::Path) {
        *state.conn.lock().expect("slot lock") =
            Some(open_encrypted_at(path, KEY_A).expect("slot connection"));
    }

    /// A backup as written up to 0.3.1: a copy of the whole database.
    fn legacy_export(main: &Connection, target: &std::path::Path) {
        main.execute_batch(&format!(
            "ATTACH DATABASE {} AS backup KEY {}; SELECT sqlcipher_export('backup');
             INSERT OR REPLACE INTO backup.sync_state VALUES ('backup_format', '1'); DETACH DATABASE backup;",
            sql_quote(&target.to_string_lossy()),
            sql_quote(PASSPHRASE)
        ))
        .expect("legacy export");
    }

    #[test]
    fn export_restore_roundtrip() {
        let dir = tempfile::tempdir().expect("tempdir");
        let vault = dir.path().join("vault.db");
        make_vault(&vault);

        let main = open_encrypted_at(&vault, KEY_A).expect("vault connection");
        let target = dir.path().join("backup.db");
        export_to(&main, &target, PASSPHRASE, BACKUP_FORMAT_VALUE).expect("export");
        drop(main);

        // Marker and counts as the validator reports them.
        let info = validate_backup(&target, PASSPHRASE).expect("validate");
        assert_eq!(info.format.as_deref(), Some(BACKUP_FORMAT_VALUE));
        assert_eq!(info.entries, 1);
        assert_eq!(info.attachments, 1);
        // Wrong passphrase ends with the curated message, without key material.
        let err = validate_backup(&target, WRONG_PASSPHRASE).expect_err("must fail");
        assert!(err.contains("wrong passphrase or not a LiVault backup"), "{err}");
        assert!(!err.contains(WRONG_PASSPHRASE), "passphrase leaked: {err}");

        // Re-key the backup onto another device key, rename it into place and
        // read it back through the normal vault path.
        let rekeyed = open_with_passphrase(&target, PASSPHRASE).expect("re-open backup");
        rekeyed
            .execute_batch(&format!("PRAGMA rekey = \"x'{KEY_B}'\";"))
            .expect("rekey");
        drop(rekeyed);
        let new_vault = dir.path().join("restored-vault.db");
        std::fs::rename(&target, &new_vault).expect("rename");
        let conn = open_encrypted_at(&new_vault, KEY_B).expect("open with new device key");
        let name: String = conn
            .query_row("SELECT description FROM licenses WHERE uuid = 'u-1'", [], |r| r.get(0))
            .expect("license row");
        assert_eq!(name, "L1");
        let attachments: i64 = conn
            .query_row("SELECT count(*) FROM attachments", [], |r| r.get(0))
            .expect("attachments count");
        assert_eq!(attachments, 1);
    }

    #[test]
    fn restore_with_wrong_passphrase_swaps_nothing() {
        let dir = tempfile::tempdir().expect("tempdir");
        let vault = dir.path().join("vault.db");
        make_vault(&vault);
        let main = open_encrypted_at(&vault, KEY_A).expect("vault connection");
        let source = dir.path().join("backup.db");
        export_to(&main, &source, PASSPHRASE, BACKUP_FORMAT_VALUE).expect("export");
        drop(main);

        let vault_bytes = std::fs::read(&vault).expect("vault bytes");
        let source_bytes = std::fs::read(&source).expect("source bytes");
        let state: SharedStoreState = Default::default();

        let err = restore_core(
            None,
            WRONG_PASSPHRASE,
            &source,
            &vault,
            KEY_A,
            false,
            &state,
        )
        .expect_err("wrong passphrase must abort");
        assert!(
            err.contains("wrong passphrase or not a LiVault backup"),
            "unexpected: {err}"
        );
        assert!(!err.contains(WRONG_PASSPHRASE), "passphrase leaked: {err}");
        // Nothing exchanged: both files stay byte-identical, no slot change.
        assert_eq!(std::fs::read(&vault).expect("vault bytes"), vault_bytes);
        assert_eq!(std::fs::read(&source).expect("source bytes"), source_bytes);
    }

    #[test]
    fn restore_rejects_non_livault_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let vault = dir.path().join("vault.db");
        make_vault(&vault);
        // A plain, unencrypted SQLite file is not a LiVault backup.
        let plain = dir.path().join("plain.db");
        let conn = rusqlite::Connection::open(&plain).expect("plain db");
        conn.execute("CREATE TABLE t (x INTEGER)", []).expect("table");
        drop(conn);

        let vault_bytes = std::fs::read(&vault).expect("vault bytes");
        let state: SharedStoreState = Default::default();
        let err = restore_core(None, PASSPHRASE, &plain, &vault, KEY_A, false, &state)
            .expect_err("must fail");
        assert!(
            err.contains("wrong passphrase or not a LiVault backup"),
            "unexpected: {err}"
        );
        assert!(!err.contains(PASSPHRASE), "passphrase leaked: {err}");
        assert_eq!(std::fs::read(&vault).expect("vault bytes"), vault_bytes);
    }

    #[test]
    fn restore_proceeds_when_pre_backup_fails() {
        enable_mock_keyring();

        // Case 1: no vault database on disk at all (fresh installation).
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("live.db");
        make_vault(&target);
        let main = open_encrypted_at(&target, KEY_A).expect("vault connection");
        let source = dir.path().join("backup.db");
        export_to(&main, &source, PASSPHRASE, BACKUP_FORMAT_VALUE).expect("export");
        drop(main);
        let vault = dir.path().join("vault.db"); // intentionally missing
        let state: SharedStoreState = Default::default();
        let outcome = restore_core(
            None,
            PASSPHRASE,
            &source,
            &vault,
            KEY_A,
            true,
            &state,
        )
        .expect("restore despite missing vault");
        assert!(outcome.pre_backup_path.is_none(), "no backup was possible");
        assert!(outcome.pre_backup_passphrase.is_none());
        // The restored vault is keyed to the device key and holds the backup's rows.
        let conn = open_encrypted_at(&vault, KEY_A).expect("vault now holds the backup");
        let entries: i64 = conn
            .query_row("SELECT count(*) FROM licenses", [], |r| r.get(0))
            .expect("entries");
        assert_eq!(entries, 1);
        drop(conn);

        // Case 2: the vault file exists but is damaged (not a valid database).
        let dir2 = tempfile::tempdir().expect("tempdir 2");
        let target2 = dir2.path().join("live.db");
        make_vault(&target2);
        let main2 = open_encrypted_at(&target2, KEY_A).expect("vault connection");
        let source2 = dir2.path().join("backup.db");
        export_to(&main2, &source2, PASSPHRASE, BACKUP_FORMAT_VALUE).expect("export");
        drop(main2);
        let vault2 = dir2.path().join("vault.db");
        std::fs::write(&vault2, b"CORRUPTED; not an sqlite file at all\r\n\r\n")
            .expect("corrupt vault seed");
        let state2: SharedStoreState = Default::default();
        let outcome2 = restore_core(
            None,
            PASSPHRASE,
            &source2,
            &vault2,
            KEY_A,
            true,
            &state2,
        )
        .expect("restore despite broken vault");
        assert!(outcome2.pre_backup_path.is_none(), "no backup was possible");
        assert!(outcome2.pre_backup_passphrase.is_none());
        let conn2 = open_encrypted_at(&vault2, KEY_A).expect("restored vault");
        let entries2: i64 = conn2
            .query_row("SELECT count(*) FROM attachments", [], |r| r.get(0))
            .expect("attachments");
        assert_eq!(entries2, 1);
    }

    #[test]
    fn a_backup_cannot_change_settings_of_the_device() {
        enable_mock_keyring();
        let dir = tempfile::tempdir().expect("tempdir");
        let origin = dir.path().join("origin.db");
        make_vault(&origin);
        let main = open_encrypted_at(&origin, KEY_A).expect("origin");
        main.execute_batch(
            "INSERT INTO sync_state VALUES ('lock_after_minutes', '-1'), ('lock_offered', '1'),
               ('last_contact_at', '2030-01-01'), ('design', 'timeline');",
        )
        .expect("settings");
        let source = dir.path().join("backup.db");
        legacy_export(&main, &source);
        drop(main);

        // This device never chose a lock time, so there is nothing to keep either.
        let vault = dir.path().join("vault.db");
        make_vault(&vault);
        let state: SharedStoreState = Default::default();
        restore_core(None, PASSPHRASE, &source, &vault, KEY_A, false, &state).expect("restore");
        let conn = open_encrypted_at(&vault, KEY_A).expect("restored vault");
        let keys: Vec<String> = conn
            .prepare("SELECT key FROM sync_state ORDER BY key")
            .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
            .expect("keys");
        assert_eq!(keys, ["design"]);
    }

    /// The tables have been the same since the first version; 0.7.0 only added fields.
    #[test]
    fn backups_of_every_released_version_are_accepted() {
        enable_mock_keyring();
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("origin.db");
        let main = open_encrypted_at(&path, KEY_A).expect("origin");
        main.execute_batch(SCHEMA).expect("schema");
        main.execute_batch(
            "INSERT INTO conflicts (license_uuid, dropped_json, created_at) VALUES ('x', '{}', '');
             INSERT INTO licenses (uuid) VALUES ('u-1');",
        )
        .expect("schema");
        // Up to 0.3.1 the whole database was exported.
        let old = dir.path().join("old.db");
        legacy_export(&main, &old);
        assert_eq!(validate_backup(&old, PASSPHRASE).expect("old backup").entries, 1);
        // Since 0.4.0 only the own entries; by then the vault has the triggers of the app.
        main.execute_batch("CREATE TRIGGER licenses_own_insert AFTER INSERT ON licenses BEGIN SELECT 1; END;")
            .expect("trigger");
        let new = dir.path().join("new.db");
        export_to(&main, &new, PASSPHRASE, BACKUP_FORMAT_VALUE).expect("export");
        assert_eq!(validate_backup(&new, PASSPHRASE).expect("new backup").entries, 1);
    }

    const NEWER_FIELDS: [(&str, &str); 6] = [
        ("vendor", "TEXT"), ("license_type", "TEXT"), ("price_cents", "INTEGER"),
        ("currency", "TEXT"), ("billing_cycle", "TEXT"), ("installed_on", "TEXT"),
    ];

    /// Turns a new vault into one as 0.6.2 left it.
    fn drop_newer_fields(conn: &Connection) {
        for (field, _) in NEWER_FIELDS {
            conn.execute_batch(&format!("ALTER TABLE licenses DROP COLUMN {field}")).expect("older table");
        }
    }

    /// Up to 0.6.2 the entries had no vendor, type, price or devices.
    #[test]
    fn a_backup_without_the_newer_fields_is_restored() {
        enable_mock_keyring();
        let dir = tempfile::tempdir().expect("tempdir");
        let origin = dir.path().join("origin.db");
        let main = open_encrypted_at(&origin, KEY_A).expect("origin");
        main.execute_batch(SCHEMA).expect("schema");
        drop_newer_fields(&main);
        main.execute_batch(
            "INSERT INTO schema_version VALUES (1);
             INSERT INTO licenses (uuid, description, notes) VALUES ('u-1', 'L1', 'bleibt');",
        )
        .expect("entry");
        let source = dir.path().join("backup.db");
        legacy_export(&main, &source);
        let vault = dir.path().join("vault.db");
        let state: SharedStoreState = Default::default();
        restore_core(None, PASSPHRASE, &source, &vault, KEY_A, false, &state).expect("restore");
        let restored = open_encrypted_at(&vault, KEY_A).expect("restored");
        let row: (String, Option<String>, Option<i64>) = restored
            .query_row("SELECT notes, vendor, price_cents FROM licenses", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .expect("entry with the new fields");
        assert_eq!(row, ("bleibt".to_string(), None, None));
    }

    /// After an update the newer fields stand at the end of the table, in the order they were
    /// added: like migrate() in clients/core/src/schema.ts, through the same store functions.
    #[test]
    fn an_upgraded_vault_keeps_every_field_through_export_and_restore() {
        use crate::store::{exec_on, query_on, savepoint_begin, savepoint_release};
        enable_mock_keyring();
        let dir = tempfile::tempdir().expect("tempdir");
        let vault = dir.path().join("vault.db");
        make_vault(&vault);
        let main = open_encrypted_at(&vault, KEY_A).expect("vault");
        drop_newer_fields(&main);

        savepoint_begin(&main, "sp1").expect("begin");
        let columns = |conn: &Connection| {
            query_on(conn, "SELECT name FROM pragma_table_info('licenses')", vec![]).expect("columns").len()
        };
        let before = columns(&main);
        // Not the order of schema.sql, so that a copy by position would be noticed.
        for (field, kind) in NEWER_FIELDS.iter().rev() {
            exec_on(&main, &format!("ALTER TABLE licenses ADD COLUMN {field} {kind}"), vec![]).expect("alter");
        }
        exec_on(&main, "INSERT OR REPLACE INTO sync_state (key, value) VALUES ('fields_backfill', '1')", vec![]).expect("mark");
        savepoint_release(&main, "sp1").expect("release");
        assert_eq!(columns(&main), before + 6);

        // A value of its own in every field.
        let names: Vec<String> = main
            .prepare("SELECT name FROM pragma_table_info('licenses')").expect("names")
            .query_map([], |r| r.get(0)).expect("names")
            .collect::<rusqlite::Result<_>>().expect("names");
        for name in &names {
            let value = match name.as_str() {
                "uuid" | "server_id" | "base_revision" | "dirty" | "deleted" => continue,
                "price_cents" => "5999".to_string(),
                "two_fa_enabled" | "is_archived" => "1".to_string(),
                "installations_count" => "3".to_string(),
                _ => format!("'wert {name}'"),
            };
            exec_on(&main, &format!("UPDATE licenses SET {name} = {value}"), vec![]).expect("fill");
        }
        let read = |conn: &Connection| -> Vec<(String, rusqlite::types::Value)> {
            names.iter()
                .map(|n| (n.clone(), conn.query_row(&format!("SELECT {n} FROM licenses"), [], |r| r.get(0)).expect("value")))
                .collect()
        };
        let expected = read(&main);

        let target = dir.path().join("backup.db");
        export_to(&main, &target, PASSPHRASE, BACKUP_FORMAT_VALUE).expect("export");
        drop(main);
        let restored = dir.path().join("restored.db");
        let state: SharedStoreState = Default::default();
        restore_core(None, PASSPHRASE, &target, &restored, KEY_A, false, &state).expect("restore");
        assert_eq!(read(&open_encrypted_at(&restored, KEY_A).expect("restored")), expected);
    }

    #[test]
    fn only_values_are_taken_from_a_backup() {
        enable_mock_keyring();
        let dir = tempfile::tempdir().expect("tempdir");
        let origin = dir.path().join("origin.db");
        let main = open_encrypted_at(&origin, KEY_A).expect("origin");
        // Passes the check of the schema, but is not the table of the app.
        main.execute_batch(
            "CREATE TABLE licenses (uuid TEXT, description TEXT DEFAULT 'fremd', extra TEXT CHECK (extra <> 'x'));
             CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
             INSERT INTO licenses VALUES ('u-1', 'L1', 'y');",
        )
        .expect("tables");
        let source = dir.path().join("backup.db");
        legacy_export(&main, &source);
        let vault = dir.path().join("vault.db");
        let state: SharedStoreState = Default::default();
        restore_core(None, PASSPHRASE, &source, &vault, KEY_A, false, &state).expect("restore");

        let fresh = open_encrypted_at(&dir.path().join("fresh.db"), KEY_A).expect("fresh");
        fresh.execute_batch(SCHEMA).expect("schema");
        let restored = open_encrypted_at(&vault, KEY_A).expect("restored");
        let schema = |conn: &Connection| -> Vec<(String, Option<String>)> {
            conn.prepare("SELECT name, sql FROM sqlite_master ORDER BY name")
                .and_then(|mut s| s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
                .expect("schema")
        };
        assert_eq!(schema(&restored), schema(&fresh));
        let name: String = restored.query_row("SELECT description FROM licenses", [], |r| r.get(0)).expect("entry");
        assert_eq!(name, "L1");
    }

    #[test]
    fn a_backup_with_a_foreign_schema_is_refused() {
        enable_mock_keyring();
        let disguised = |set: &str| {
            format!(
                "CREATE TRIGGER fremd AFTER DELETE ON sync_state BEGIN
                   INSERT OR REPLACE INTO sync_state VALUES ('lock_after_minutes', '-1'); END;
                 PRAGMA writable_schema = ON;
                 UPDATE sqlite_master SET {set} WHERE name = 'fremd';
                 PRAGMA writable_schema = OFF;"
            )
        };
        let cases = [
            "CREATE TRIGGER fremd AFTER DELETE ON sync_state BEGIN SELECT 1; END;".to_string(),
            "CREATE TRIGGER licenses_own_insert AFTER INSERT ON sync_state BEGIN SELECT 1; END;".to_string(),
            "CREATE VIEW fremd AS SELECT * FROM licenses;".to_string(),
            "CREATE TABLE fremd (x);".to_string(),
            "CREATE INDEX fremd ON licenses (description);".to_string(),
            disguised("type = 'table'"),
            "PRAGMA writable_schema = ON;
             UPDATE sqlite_master SET sql = sql || '; CREATE TABLE eingeschleust (x)' WHERE name = 'conflicts';
             PRAGMA writable_schema = OFF;"
                .to_string(),
            disguised("type = 'Trigger'"),
            disguised("type = 'table', name = 'conflicts', tbl_name = 'conflicts'"),
            disguised("type = 'index', name = 'idx_attachments_license', tbl_name = 'attachments'"),
        ];
        for case in cases {
            let dir = tempfile::tempdir().expect("tempdir");
            let origin = dir.path().join("origin.db");
            make_vault(&origin);
            let main = open_encrypted_at(&origin, KEY_A).expect("origin");
            let source = dir.path().join("backup.db");
            legacy_export(&main, &source);
            drop(main);
            validate_backup(&source, PASSPHRASE).expect("fine before");
            let forged = open_with_passphrase(&source, PASSPHRASE).expect("backup");
            forged.execute_batch(&case).unwrap_or_else(|e| panic!("{case}: {e}"));
            drop(forged);

            let vault = dir.path().join("vault.db");
            make_vault(&vault);
            let before = std::fs::read(&vault).expect("vault");
            let state: SharedStoreState = Default::default();
            restore_core(None, PASSPHRASE, &source, &vault, KEY_A, false, &state).expect_err(&case);
            assert_eq!(std::fs::read(&vault).expect("vault"), before, "{case}");
        }
    }

    #[test]
    fn restore_wipes_connection_context() {
        enable_mock_keyring();
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("live.db");
        make_vault(&target);
        fill_sync_context(&target, false);
        let main = open_encrypted_at(&target, KEY_A).expect("vault connection");
        // Otherwise the new device would believe its data is already on the NAS.
        main.execute("INSERT INTO sync_state VALUES ('offsite_status_smb', '{}')", []).expect("status");
        let source = dir.path().join("backup.db");
        legacy_export(&main, &source);
        drop(main);

        let vault = dir.path().join("vault.db");
        make_vault(&vault);
        fill_sync_context(&vault, true); // local copy also has server rows + marker
        let conn = open_encrypted_at(&vault, KEY_A).expect("vault connection");
        conn.execute("INSERT INTO sync_state VALUES ('lock_after_minutes', '0')", []).expect("lock time");
        drop(conn);

        // The store connection is live before the restore (closed afterwards).
        let state: SharedStoreState = Default::default();
        let slot_db = dir.path().join("slot.db");
        fill_store_slot(&state, &slot_db);
        let ok = restore_core(
            None,
            PASSPHRASE,
            &source,
            &vault,
            KEY_A,
            false,
            &state,
        )
        .expect("restore");
        assert!(ok.pre_backup_path.is_none() && ok.pre_backup_passphrase.is_none());
        assert!(state.conn.lock().expect("slot lock").is_none(), "store connection must be closed");

        let conn = open_encrypted_at(&vault, KEY_A).expect("restored vault");
        let server: Option<String> = conn
            .query_row(
                "SELECT value FROM sync_state WHERE key = 'server_url'",
                [],
                |r| r.get(0),
            )
            .ok();
        assert_eq!(server, None, "server_url must be gone");
        let lock_after: String = conn
            .query_row("SELECT value FROM sync_state WHERE key = 'lock_after_minutes'", [], |r| r.get(0))
            .expect("the lock time of this device stays");
        assert_eq!(lock_after, "0");
        let marker: Option<String> = conn
            .query_row(
                "SELECT value FROM sync_state WHERE key = 'backup_format'",
                [],
                |r| r.get(0),
            )
            .ok();
        assert_eq!(marker, None, "backup_format must be gone");
        let offsite: i64 = conn
            .query_row("SELECT count(*) FROM sync_state WHERE key LIKE 'offsite%'", [], |r| r.get(0))
            .expect("offsite");
        assert_eq!(offsite, 0);
        // Data still there, and the markers that must survive did survive.
        let entries: i64 = conn
            .query_row("SELECT count(*) FROM licenses", [], |r| r.get(0))
            .expect("entries");
        assert_eq!(entries, 1);
        let last_backup_at: String = conn
            .query_row(
                "SELECT value FROM sync_state WHERE key = 'last_backup_at'",
                [],
                |r| r.get(0),
            )
            .expect("last_backup_at must survive");
        assert_eq!(last_backup_at, "2026-11-01T00:00:00Z");
    }

    #[test]
    fn restore_keeps_the_source_backup_file_openable() {
        enable_mock_keyring();
        let dir = tempfile::tempdir().expect("tempdir");
        let vault = dir.path().join("vault.db");
        make_vault(&vault);
        fill_sync_context(&vault, false);
        let main = open_encrypted_at(&vault, KEY_A).expect("vault connection");
        let source = dir.path().join("backup.db");
        legacy_export(&main, &source);
        drop(main);

        let state: SharedStoreState = Default::default();
        let outcome = restore_core(None, PASSPHRASE, &source, &vault, KEY_A, false, &state)
            .expect("restore");
        assert!(outcome.pre_backup_path.is_none() && outcome.pre_backup_passphrase.is_none());

        // The original backup file survived the restore: it still opens with
        // the passphrase and reports the unchanged marker and counts.
        let info = validate_backup(&source, PASSPHRASE).expect("source backup must stay openable");
        assert_eq!(info.format.as_deref(), Some(BACKUP_FORMAT_VALUE));
        assert_eq!(info.entries, 1);
        assert_eq!(info.attachments, 1);

        // No work copy is left behind next to the source.
        assert!(!dir.path().join("backup.db.work").exists());

        // The new vault holds the backup's data under the device key.
        let conn = open_encrypted_at(&vault, KEY_A).expect("restored vault");
        let entries: i64 = conn
            .query_row("SELECT count(*) FROM licenses", [], |r| r.get(0))
            .expect("entries");
        assert_eq!(entries, 1);
        let attachments: i64 = conn
            .query_row("SELECT count(*) FROM attachments", [], |r| r.get(0))
            .expect("attachments count");
        assert_eq!(attachments, 1);
    }

    /// Every way a row can carry server data, next to the own entry of make_vault.
    fn add_server_rows(conn: &Connection) {
        conn.execute_batch(
            "INSERT INTO licenses (uuid, description, server_id, base_revision) VALUES
               ('s-1', 'SERVERGEHEIM-pulled', 7, 3),
               ('s-2', 'SERVERGEHEIM-pushed', NULL, 1),
               ('s-3', 'SERVERGEHEIM-idonly', 9, 0);
             INSERT INTO attachments (license_uuid, original_name, content, base_revision) VALUES
               ('s-1', 'SERVERGEHEIM-1.pdf', CAST('SERVERGEHEIM-blob' AS BLOB), 2),
               ('s-1', 'SERVERGEHEIM-local-on-server.pdf', NULL, 0),
               (NULL, 'SERVERGEHEIM-orphan.pdf', NULL, 0),
               ('u-1', 'SERVERGEHEIM-on-own.pdf', NULL, 4);
             INSERT INTO conflicts (license_uuid, dropped_json, created_at) VALUES ('s-1', 'SERVERGEHEIM-conflict', '');
             CREATE TABLE later_feature (v TEXT);
             INSERT INTO later_feature VALUES ('SERVERGEHEIM-unknown-table');
             INSERT INTO sync_state (key, value) VALUES ('design', 'timeline'), ('someday', 'SERVERGEHEIM-state');",
        )
        .expect("server rows");
    }

    #[test]
    fn export_leaves_out_server_data() {
        let dir = tempfile::tempdir().expect("tempdir");
        let vault = dir.path().join("vault.db");
        make_vault(&vault);
        let main = open_encrypted_at(&vault, KEY_A).expect("vault");
        add_server_rows(&main);
        assert_eq!(own_entries(&main).expect("counts"), (1, 3));
        let target = dir.path().join("backup.db");
        export_to(&main, &target, PASSPHRASE, BACKUP_FORMAT_VALUE).expect("export");

        let info = validate_backup(&target, PASSPHRASE).expect("validate");
        assert_eq!((info.entries, info.attachments), (1, 1));
        let conn = open_with_passphrase(&target, PASSPHRASE).expect("open");
        let name: String = conn.query_row("SELECT description FROM licenses", [], |r| r.get(0)).expect("name");
        assert_eq!(name, "L1");
        let keys: String = conn
            .query_row("SELECT group_concat(key) FROM (SELECT key FROM sync_state ORDER BY key)", [], |r| r.get(0))
            .expect("keys");
        assert_eq!(keys, "backup_format,design");
    }

    #[test]
    fn export_file_contains_no_server_bytes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let vault = dir.path().join("vault.db");
        make_vault(&vault);
        let main = open_encrypted_at(&vault, KEY_A).expect("vault");
        add_server_rows(&main);
        let target = dir.path().join("backup.db");
        export_to(&main, &target, PASSPHRASE, BACKUP_FORMAT_VALUE).expect("export");
        drop(main);
        // Decrypt into a plain file, so that free pages are searched as well.
        let plain = dir.path().join("plain.db");
        let conn = open_with_passphrase(&target, PASSPHRASE).expect("open");
        conn.execute_batch(&format!(
            "ATTACH DATABASE {} AS plain KEY ''; SELECT sqlcipher_export('plain'); DETACH DATABASE plain;",
            sql_quote(&plain.to_string_lossy())
        ))
        .expect("decrypt");
        let free: i64 = conn.query_row("PRAGMA freelist_count", [], |r| r.get(0)).expect("freelist");
        assert_eq!(free, 0, "no page may have held other rows before");
        let bytes = std::fs::read(&plain).expect("bytes");
        assert!(bytes.windows(2).any(|w| w == b"L1"));
        assert!(!bytes.windows(12).any(|w| w == b"SERVERGEHEIM"));
    }

    #[test]
    fn backup_refused_while_connected() {
        let dir = tempfile::tempdir().expect("tempdir");
        let vault = dir.path().join("vault.db");
        make_vault(&vault);
        let conn = open_encrypted_at(&vault, KEY_A).expect("vault");
        ensure_standalone(&conn).expect("standalone");
        conn.execute("INSERT INTO sync_state VALUES ('server_url', 'https://example.invalid')", []).expect("connect");
        let err = ensure_standalone(&conn).expect_err("must refuse");
        assert_eq!(err, "backup not available while connected to a server");
        let target = dir.path().join("backup.db");
        export_to(&conn, &target, PASSPHRASE, BACKUP_FORMAT_VALUE).expect_err("export must refuse");
        assert!(!target.exists());

        ensure_restore_allowed(&vault, KEY_A).expect_err("restore must refuse");
        ensure_restore_allowed(&dir.path().join("missing.db"), KEY_A).expect("new device");
        let broken = dir.path().join("broken.db");
        std::fs::write(&broken, b"not a database at all, just text").expect("seed");
        ensure_restore_allowed(&broken, KEY_A).expect("damaged vault");
    }
}
