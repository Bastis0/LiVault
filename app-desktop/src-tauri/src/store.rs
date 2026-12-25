// SQL store adapter: Tauri commands around a single SQLCipher connection in
// Tauri state. Value crossing rules (contract with the TS bridge, Task 3):
// - SQL BLOB cells travel as a string "b64:" + base64, also on the way in as
//   parameters. Caveat: a TEXT value starting with the same prefix cannot be
//   represented; the core never produces one (only attachments.content is BLOB).
// - NULL stays null, INTEGER/REAL stay numbers, TEXT stays a string.
// Transactions are driven from TS (FIFO in the adapter): the Rust side only
// executes savepoint/commit/rollback control statements on request.

use crate::db;
use base64::Engine;
use rusqlite::types::{Value, ValueRef};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, State};

pub const BLOB_PREFIX: &str = "b64:";

// ---- Value DTOs ----

/// SQLite value at the Tauri boundary. BLOBs use "b64:" + base64 (Text variant).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SqlValueDto {
    Null,
    Bool(bool),
    Int(i64),
    Real(f64),
    Text(String),
}

/// One row: column name to value (duplicate column names collapse, last wins,
/// like in the node adapter).
pub type Row = HashMap<String, SqlValueDto>;

#[derive(Debug, Serialize)]
pub struct ExecResult {
    pub changes: i64,
    pub last_insert_rowid: i64,
}

// ---- Parameter conversion ----

fn to_sql_params(params: Vec<SqlValueDto>) -> Result<Vec<Value>, String> {
    params
        .into_iter()
        .map(|p| {
            Ok(match p {
                SqlValueDto::Null => Value::Null,
                // SQLite has no real boolean; the core binds it as 0/1.
                SqlValueDto::Bool(b) => Value::Integer(if b { 1 } else { 0 }),
                SqlValueDto::Int(v) => Value::Integer(v),
                SqlValueDto::Real(v) => Value::Real(v),
                SqlValueDto::Text(s) => match s.strip_prefix(BLOB_PREFIX) {
                    Some(encoded) => Value::Blob(
                        base64::engine::general_purpose::STANDARD
                            .decode(encoded)
                            .map_err(|_| "invalid base64 blob parameter".to_string())?,
                    ),
                    None => Value::Text(s),
                },
            })
        })
        .collect()
}

fn value_ref_to_dto(value: ValueRef<'_>) -> SqlValueDto {
    match value {
        ValueRef::Null => SqlValueDto::Null,
        ValueRef::Integer(v) => SqlValueDto::Int(v),
        ValueRef::Real(v) => SqlValueDto::Real(v),
        ValueRef::Text(t) => SqlValueDto::Text(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => SqlValueDto::Text(format!(
            "{BLOB_PREFIX}{}",
            base64::engine::general_purpose::STANDARD.encode(b)
        )),
    }
}

// ---- Core operations (testable without Tauri boot) ----

pub fn exec_on(
    conn: &Connection,
    sql: &str,
    params: Vec<SqlValueDto>,
) -> Result<ExecResult, String> {
    let sql_params = to_sql_params(params)?;
    let mut stmt = conn.prepare(sql).map_err(sql_err)?;
    let changes = stmt
        .execute(rusqlite::params_from_iter(sql_params))
        .map_err(sql_err)? as i64;
    Ok(ExecResult {
        changes,
        last_insert_rowid: conn.last_insert_rowid(),
    })
}

pub fn query_on(
    conn: &Connection,
    sql: &str,
    params: Vec<SqlValueDto>,
) -> Result<Vec<Row>, String> {
    let sql_params = to_sql_params(params)?;
    let mut stmt = conn.prepare(sql).map_err(sql_err)?;
    let names: Vec<String> = stmt.column_names().map(|s| s.to_string()).collect();

    let mut rows = stmt
        .query(rusqlite::params_from_iter(sql_params))
        .map_err(sql_err)?;
    let mut out: Vec<Row> = Vec::new();
    while let Ok(Some(row)) = rows.next() {
        let mut map: Row = HashMap::with_capacity(names.len());
        for (i, name) in names.iter().enumerate() {
            if let Ok(v) = row.get_ref(i) {
                map.insert(name.clone(), value_ref_to_dto(v));
            }
        }
        out.push(map);
    }
    Ok(out)
}

fn sql_err(e: rusqlite::Error) -> String {
    format!("sql error: {e}")
}

/// Runs `op` while the connection mutex is held and the live connection is
/// gone: `conn` is set to `None` first, then `op` runs (e.g. a file swap onto
/// the vault database), and the mutex is only released afterwards. A
/// concurrent store command therefore cannot lazily reopen the old file in
/// between (`with_conn` blocks until the gate is done); the next store
/// command reopens lazily against whatever file is in place then.
pub fn with_conn_closed<T>(
    state: &SharedStoreState,
    op: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = state
        .conn
        .lock()
        .map_err(|_| "store connection lock poisoned".to_string())?;
    *guard = None;
    op()
}

// ---- State and commands ----

#[derive(Default)]
pub struct StoreState {
    pub conn: Mutex<Option<Connection>>,
}

pub type SharedStoreState = Arc<StoreState>;

/// Opens the encrypted database on first use (lazy, so a missing keyring does
/// not keep the whole app from starting; the UI gets a clear error instead).
fn with_conn<T>(
    app: AppHandle,
    state: &SharedStoreState,
    op: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = state
        .conn
        .lock()
        .map_err(|_| "store connection lock poisoned".to_string())?;
    if guard.is_none() {
        *guard = Some(db::open_store_db(&app)?);
    }
    op(guard.as_ref().expect("connection present"))
}

async fn run_blocking<T, F>(app: AppHandle, state: SharedStoreState, op: F) -> Result<T, String>
where
    F: FnOnce(&Connection) -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || with_conn(app, &state, op))
        .await
        .map_err(|e| format!("store task failed: {e}"))?
}

#[tauri::command]
pub async fn sqlite_exec(
    app: AppHandle,
    state: State<'_, SharedStoreState>,
    sql: String,
    params: Vec<SqlValueDto>,
) -> Result<ExecResult, String> {
    run_blocking(app, state.inner().clone(), move |conn| {
        exec_on(conn, &sql, params)
    })
    .await
}

#[tauri::command]
pub async fn sqlite_query(
    app: AppHandle,
    state: State<'_, SharedStoreState>,
    sql: String,
    params: Vec<SqlValueDto>,
) -> Result<Vec<Row>, String> {
    run_blocking(app, state.inner().clone(), move |conn| {
        query_on(conn, &sql, params)
    })
    .await
}

// ---- Transaction control ----

/// Savepoint names come from the TS bridge; keep them to plain identifiers.
fn validate_savepoint_name(name: &str) -> Result<(), String> {
    let ok = !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    if !ok {
        return Err("invalid savepoint name".to_string());
    }
    Ok(())
}

fn exec_control(conn: &Connection, statement: &str) -> Result<(), String> {
    // Control statements return no rows; use the batch API.
    conn.execute_batch(statement).map_err(sql_err)?;
    Ok(())
}

pub fn savepoint_begin(conn: &Connection, name: &str) -> Result<(), String> {
    validate_savepoint_name(name)?;
    let outermost = conn.is_autocommit();
    exec_control(conn, &format!("SAVEPOINT {name}"))?;
    if outermost {
        // Changes nothing but takes the write lock now, waiting if needed. If the
        // transaction read first and another connection wrote in between, SQLite
        // would refuse its write at once. Before the first migration the table is
        // missing, and nobody else writes yet.
        let _ = conn.execute_batch("UPDATE sync_state SET value = value WHERE 0;");
    }
    Ok(())
}

pub fn savepoint_rollback(conn: &Connection, name: &str) -> Result<(), String> {
    validate_savepoint_name(name)?;
    exec_control(conn, &format!("ROLLBACK TO {name}"))
}

pub fn savepoint_release(conn: &Connection, name: &str) -> Result<(), String> {
    validate_savepoint_name(name)?;
    exec_control(conn, &format!("RELEASE {name}"))
}

pub fn commit_tx(conn: &Connection) -> Result<(), String> {
    exec_control(conn, "COMMIT")
}

pub fn rollback_tx(conn: &Connection) -> Result<(), String> {
    exec_control(conn, "ROLLBACK")
}

#[tauri::command]
pub async fn sqlite_savepoint_begin(
    app: AppHandle,
    state: State<'_, SharedStoreState>,
    name: String,
) -> Result<(), String> {
    run_blocking(app, state.inner().clone(), move |conn| {
        savepoint_begin(conn, &name)
    })
    .await
}

#[tauri::command]
pub async fn sqlite_savepoint_rollback(
    app: AppHandle,
    state: State<'_, SharedStoreState>,
    name: String,
) -> Result<(), String> {
    run_blocking(app, state.inner().clone(), move |conn| {
        savepoint_rollback(conn, &name)
    })
    .await
}

#[tauri::command]
pub async fn sqlite_savepoint_release(
    app: AppHandle,
    state: State<'_, SharedStoreState>,
    name: String,
) -> Result<(), String> {
    run_blocking(app, state.inner().clone(), move |conn| {
        savepoint_release(conn, &name)
    })
    .await
}

#[tauri::command]
pub async fn sqlite_commit(
    app: AppHandle,
    state: State<'_, SharedStoreState>,
) -> Result<(), String> {
    run_blocking(app, state.inner().clone(), commit_tx).await
}

#[tauri::command]
pub async fn sqlite_rollback(
    app: AppHandle,
    state: State<'_, SharedStoreState>,
) -> Result<(), String> {
    run_blocking(app, state.inner().clone(), rollback_tx).await
}

/// Closes the store connection; the next store command reopens it lazily
/// against whatever database file is in place then. Used around file swaps
/// (e.g. a backup restore) so no live connection pins the old vault file.
#[tauri::command]
pub async fn vault_close(state: State<'_, SharedStoreState>) -> Result<(), String> {
    with_conn_closed(state.inner(), || Ok(()))
}

// ---- Tests ----

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "0102030405060708090a0b0c0d0e0f100102030405060708090a0b0c0d0e0f10";

    fn open(path: &std::path::Path) -> Connection {
        crate::db::open_encrypted_at(path, KEY).expect("open encrypted test db")
    }

    fn text(v: &str) -> SqlValueDto {
        SqlValueDto::Text(v.to_string())
    }

    #[test]
    fn a_transaction_that_reads_first_can_still_write() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("vault.db");
        let page = open(&path);
        page.execute_batch("CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);").expect("schema");
        // The NAS copy writes its status through a second connection.
        let copy = open(&path);
        copy.busy_timeout(std::time::Duration::ZERO).expect("timeout");

        savepoint_begin(&page, "sp1").expect("begin");
        query_on(&page, "SELECT * FROM sync_state", vec![]).expect("read");
        let _ = copy.execute("INSERT INTO sync_state VALUES ('status', '1')", []);
        exec_on(&page, "INSERT INTO sync_state VALUES ('page', '1')", vec![]).expect("write after read");
        savepoint_release(&page, "sp1").expect("commit");
        copy.execute("INSERT INTO sync_state VALUES ('later', '1')", []).expect("free again");
    }

    #[test]
    fn exec_and_query_roundtrip_text_int_real_null_blob() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = open(&dir.path().join("roundtrip.db"));

        exec_on(
            &conn,
            "CREATE TABLE t (id INTEGER PRIMARY KEY, s TEXT, n INTEGER, r REAL, b BLOB)",
            vec![],
        )
        .expect("create table");

        let res = exec_on(
            &conn,
            "INSERT INTO t (s, n, r, b) VALUES (?, ?, ?, ?)",
            vec![
                text("hello"),
                SqlValueDto::Int(42),
                SqlValueDto::Real(3.5),
                SqlValueDto::Null,
            ],
        )
        .expect("insert first row");
        assert_eq!(res.changes, 1);
        assert!(res.last_insert_rowid >= 1);

        // BLOB [0, 255, 0] and the empty BLOB ("b64:").
        let blob = text("b64:AAPw");
        exec_on(
            &conn,
            "INSERT INTO t (s, n, r, b) VALUES (?, ?, ?, ?)",
            vec![
                text("withblob"),
                SqlValueDto::Int(7),
                SqlValueDto::Null,
                blob.clone(),
            ],
        )
        .expect("insert blob row");
        exec_on(
            &conn,
            "INSERT INTO t (s, n, r, b) VALUES (?, ?, ?, ?)",
            vec![
                text("withempty"),
                SqlValueDto::Null,
                SqlValueDto::Null,
                text("b64:"),
            ],
        )
        .expect("insert empty blob row");

        // A blob also crosses on the way in.
        let counts =
            query_on(&conn, "SELECT id, s, n, r, b FROM t ORDER BY id", vec![]).expect("select");
        assert_eq!(counts.len(), 3);
        assert_eq!(counts[0].get("s"), Some(&text("hello")));
        assert_eq!(counts[0].get("n"), Some(&SqlValueDto::Int(42)));
        assert_eq!(counts[0].get("r"), Some(&SqlValueDto::Real(3.5)));
        assert_eq!(counts[0].get("b"), Some(&SqlValueDto::Null));
        assert_eq!(counts[1].get("b"), Some(&blob));
        assert_eq!(counts[2].get("b"), Some(&text("b64:")));

        // Parameters with the b64 prefix are decoded into real BLOB cells.
        let rows = query_on(
            &conn,
            "SELECT count(t.id) AS c FROM t WHERE t.b = ?",
            vec![text("b64:AAPw")],
        )
        .expect("filter by blob");
        assert_eq!(rows[0].get("c"), Some(&SqlValueDto::Int(1)));
    }

    #[test]
    fn savepoint_commit_rollback_and_stuck_release_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = open(&dir.path().join("savepoints.db"));
        exec_on(&conn, "CREATE TABLE t (v INTEGER)", vec![]).expect("create table");

        // Rollback removes the data written inside the block.
        savepoint_begin(&conn, "sp_rb").expect("begin");
        exec_on(&conn, "INSERT INTO t (v) VALUES (1)", vec![]).expect("insert 1");
        exec_on(&conn, "INSERT INTO t (v) VALUES (2)", vec![]).expect("insert 2");
        savepoint_rollback(&conn, "sp_rb").expect("rollback");
        savepoint_release(&conn, "sp_rb").expect("release after rollback");
        let rows = query_on(&conn, "SELECT count(t.v) AS c FROM t", vec![]).expect("count");
        assert_eq!(rows[0].get("c"), Some(&SqlValueDto::Int(0)));

        // Release keeps the data written inside the block.
        savepoint_begin(&conn, "sp_ok").expect("begin");
        exec_on(&conn, "INSERT INTO t (v) VALUES (10)", vec![]).expect("insert 10");
        savepoint_release(&conn, "sp_ok").expect("release");
        let rows = query_on(&conn, "SELECT count(t.v) AS c FROM t", vec![]).expect("count");
        assert_eq!(rows[0].get("c"), Some(&SqlValueDto::Int(1)));

        // Nested: sp_n1 open, sp_n2 open, inner released (merges into sp_n1's
        // scope), then the outer block rolls back: only sp_n1's undo happens.
        savepoint_begin(&conn, "sp_n1").expect("begin sp_n1");
        savepoint_begin(&conn, "sp_n2").expect("begin sp_n2");
        exec_on(&conn, "INSERT INTO t (v) VALUES (20)", vec![]).expect("insert 20");
        savepoint_release(&conn, "sp_n2").expect("release inner");
        savepoint_rollback(&conn, "sp_n1").expect("rollback outer");
        savepoint_release(&conn, "sp_n1").expect("release outer");
        let rows = query_on(&conn, "SELECT count(t.v) AS c FROM t", vec![]).expect("count");
        assert_eq!(rows[0].get("c"), Some(&SqlValueDto::Int(1)));

        // SQLite destroys inner savepoints when rolling back to an outer one;
        // releasing a destroyed savepoint afterwards then fails with a clear
        // error. (The TS FIFO adapter makes the case unreachable; it documents
        // the underlying SAVEPOINT semantics.)
        savepoint_begin(&conn, "sp_x1").expect("begin sp_x1");
        savepoint_begin(&conn, "sp_x2").expect("begin sp_x2");
        savepoint_rollback(&conn, "sp_x1").expect("rollback to outer");
        let err = savepoint_release(&conn, "sp_x2").expect_err("stale release must fail");
        assert!(err.contains("no such savepoint"), "unexpected: {err}");
    }

    #[test]
    fn transactions_commit_and_rollback() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = open(&dir.path().join("tx.db"));
        exec_on(&conn, "CREATE TABLE t (v INTEGER)", vec![]).expect("create table");

        commit_tx(&conn).expect_err("commit without transaction must fail");
        exec_control(&conn, "BEGIN").expect("begin explicit tx");
        exec_on(&conn, "INSERT INTO t (v) VALUES (5)", vec![]).expect("insert tx");
        commit_tx(&conn).expect("commit");
        assert_eq!(
            query_on(&conn, "SELECT count(t.v) AS c FROM t", vec![]).expect("count")[0]
                .get("c")
                .cloned(),
            Some(SqlValueDto::Int(1))
        );

        exec_control(&conn, "BEGIN").expect("begin explicit tx 2");
        exec_on(&conn, "INSERT INTO t (v) VALUES (6)", vec![]).expect("insert tx 2");
        rollback_tx(&conn).expect("rollback");
        let c = query_on(&conn, "SELECT count(t.v) AS c FROM t", vec![]).expect("count");
        assert_eq!(c[0].get("c"), Some(&SqlValueDto::Int(1)));
    }

    #[test]
    fn second_connection_with_wrong_key_fails() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("wrongkey.db");
        {
            let conn = open(&path);
            exec_on(&conn, "CREATE TABLE t (v INTEGER)", vec![]).expect("create table");
            exec_on(&conn, "INSERT INTO t (v) VALUES (1)", vec![]).expect("insert");
        }
        let wrong = "fedcba0987654321fedcba0987654321fedcba0987654321fedcba0987654321";
        let err = crate::db::open_encrypted_at(&path, wrong).expect_err("wrong key must fail");
        assert!(err.contains("decryption failed"), "unexpected: {err}");
        // The correct key still opens the data.
        let conn = open(&path);
        let rows = query_on(&conn, "SELECT v FROM t", vec![]).expect("read back");
        assert_eq!(rows[0].get("v"), Some(&SqlValueDto::Int(1)));
    }

    #[test]
    fn no_key_material_in_error_messages() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("nokeyleak.db");
        {
            let conn = open(&path);
            exec_on(&conn, "CREATE TABLE t (v INTEGER)", vec![]).expect("create table");
        }
        let wrong = "abababababababababababababababababababababababababababababababab";
        let err = crate::db::open_encrypted_at(&path, wrong).expect_err("must fail");
        assert!(!err.contains(wrong), "key leaked in message: {err}");
        assert!(!err.to_lowercase().contains("pragma key"));
    }

    #[test]
    fn syntax_errors_are_reported_not_panicking() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = open(&dir.path().join("syntax.db"));
        let err = exec_on(&conn, "INSERT INTO does_not_exist (v) VALUES (1)", vec![])
            .expect_err("bad sql must fail");
        assert!(err.contains("sql error"));
    }

    #[test]
    fn invalid_savepoint_names_are_rejected() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = open(&dir.path().join("spnames.db"));
        assert!(savepoint_begin(&conn, "ok_name1").is_ok());
        assert!(savepoint_begin(&conn, "b; DROP TABLE t").is_err());
        assert!(savepoint_begin(&conn, "").is_err());
        assert!(savepoint_release(&conn, "n\u{e4}me").is_err());
    }

    /// The close-and-swap gate must serialize against plain `with_conn`-style
    /// access: no other thread can acquire the connection mutex while the
    /// swap operation runs — so no parallel store command can lazily reopen
    /// the old vault file between the close and the file exchange (race
    /// ruling in the phase plan's ledger).
    #[test]
    fn with_conn_closed_holds_the_mutex_for_the_whole_cycle() {
        let state: SharedStoreState = Default::default();
        // A live connection first: a restore always runs against one.
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("slot.db");
        *state.conn.lock().expect("slot lock") = Some(open(&path));

        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let handle = std::thread::spawn({
            let state = state.clone();
            move || {
                with_conn_closed(&state, || {
                    started_tx.send(()).expect("signal start");
                    // Simulates the in-flight file swap: the gate keeps the
                    // mutex only while this is running.
                    release_rx.recv().expect("release signal");
                    Ok(())
                })
            }
        });
        started_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("swap operation must start");

        // While the swap runs the connection mutex is held: a parallel store
        // command cannot sneak in and reopen the old file.
        assert!(
            state.conn.try_lock().is_err(),
            "connection mutex must be held while the swap operation runs"
        );

        release_tx.send(()).expect("release");
        handle.join().expect("gate thread").expect("gate ran clean");

        // Afterwards the connection is closed (lazy reopen on next command),
        // which a later with_conn call observes.
        let guard = state.conn.lock().expect("slot lock");
        assert!(guard.is_none(), "connection must stay closed after the gate");
    }
}
