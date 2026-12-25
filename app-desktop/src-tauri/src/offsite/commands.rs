// Commands for the settings page. Stored passwords never go back to the page,
// only whether there is one.

use super::config::{self, TargetConfig, TargetInput, TargetKind};
use super::run::{self, Job, Status, TempDir};
use super::{name, OffsiteError, Result};
use crate::{backup, db};
use rusqlite::Connection;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use tauri::{AppHandle, Manager};

/// Held during a run and a restore, so that only one of them is active.
static BUSY: Mutex<()> = Mutex::new(());

/// Read: a command here has its own connection to the database. Write: a restore
/// replaces the file. The store only closes its own connection for that, and an
/// open file could not be renamed on Windows.
static VAULT_FILE: RwLock<()> = RwLock::new(());

/// Waits for commands that are using the database and keeps new ones out.
pub fn block_vault() -> RwLockWriteGuard<'static, ()> {
    VAULT_FILE.write().unwrap_or_else(|p| p.into_inner())
}

/// A connection that cannot outlive its permission: fields drop in this order.
struct Vault {
    conn: Connection,
    _in_use: RwLockReadGuard<'static, ()>,
}

impl std::ops::Deref for Vault {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        &self.conn
    }
}

fn open_guarded(open: impl FnOnce() -> Result<Connection>) -> Result<Vault> {
    // Not waiting: a restore may be asking the user where to save something.
    let in_use = match VAULT_FILE.try_read() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(p)) => p.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => {
            return Err(OffsiteError::new("Es wird gerade eine Sicherung eingespielt."));
        }
    };
    Ok(Vault { conn: open()?, _in_use: in_use })
}

pub fn reserve() -> Result<MutexGuard<'static, ()>> {
    match BUSY.try_lock() {
        Ok(guard) => Ok(guard),
        Err(std::sync::TryLockError::Poisoned(p)) => Ok(p.into_inner()),
        Err(std::sync::TryLockError::WouldBlock) => {
            Err(OffsiteError::new("Es läuft gerade eine Sicherung. Bitte einen Moment warten."))
        }
    }
}

/// Upper limit when the NAS does not tell the size of a file.
const MAX_DOWNLOAD: u64 = 4 * 1024 * 1024 * 1024;

async fn blocking<T: Send + 'static>(task: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| OffsiteError::new("Der Vorgang wurde unerwartet beendet."))?
}

fn folder(app: &AppHandle, name: &str) -> Result<PathBuf> {
    let cache = app.path().app_cache_dir().map_err(|_| OffsiteError::new("Der Zwischenspeicher der App fehlt."))?;
    Ok(cache.join("offsite").join(name))
}

fn standalone_vault(app: &AppHandle) -> Result<Vault> {
    let vault = open_guarded(|| {
        db::open_store_db(app).map_err(|_| OffsiteError::new("Die Datenbank auf diesem Gerät ist gerade nicht lesbar."))
    })?;
    backup::ensure_standalone(&vault)
        .map_err(|_| OffsiteError::new("Mit verbundenem Server ist die Sicherung gesperrt."))?;
    Ok(vault)
}

fn now_text() -> String {
    backup::rfc3339_now()
}

#[derive(Serialize)]
pub struct TargetState {
    enabled: bool,
    config: Option<TargetConfig>,
    password_set: bool,
    fingerprint: Option<String>,
    status: Status,
}

#[derive(Serialize)]
pub struct OffsiteState {
    passphrase_set: bool,
    device_name: String,
    own_entries: i64,
    smb: TargetState,
    webdav: TargetState,
}

fn target_state(vault: &Connection, kind: TargetKind) -> Result<TargetState> {
    let target = config::load_target(kind)?;
    Ok(TargetState {
        enabled: target.as_ref().is_some_and(|t| t.enabled),
        password_set: target.as_ref().is_some_and(|t| t.password.is_some()),
        fingerprint: target.as_ref().and_then(|t| t.fingerprint.clone()),
        config: target.map(|t| t.config),
        status: run::read_status(vault, kind, &now_text())?,
    })
}

#[tauri::command]
pub async fn offsite_state(app: AppHandle) -> Result<OffsiteState> {
    blocking(move || {
        let vault = standalone_vault(&app)?;
        Ok(OffsiteState {
            passphrase_set: config::load_passphrase()?.is_some(),
            device_name: config::load_or_create_device()?.name,
            own_entries: backup::own_entries(&vault).map_err(OffsiteError::new)?.0,
            smb: target_state(&vault, TargetKind::Smb)?,
            webdav: target_state(&vault, TargetKind::Webdav)?,
        })
    })
    .await
}

#[tauri::command]
pub async fn offsite_save_passphrase(app: AppHandle, passphrase: String) -> Result<()> {
    blocking(move || {
        let vault = standalone_vault(&app)?;
        let changed = config::load_passphrase()?.as_deref() != Some(passphrase.as_str());
        config::save_passphrase(&passphrase)?;
        if changed {
            // The newest copy should open with the passphrase the user knows now.
            for kind in TargetKind::ALL {
                let status = run::read_status(&vault, kind, &now_text())?;
                run::write_status(&vault, kind, &Status { saved_count: None, ..status })?;
            }
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn offsite_save_device_name(app: AppHandle, name: String) -> Result<()> {
    blocking(move || {
        standalone_vault(&app)?;
        config::save_device_name(&name)
    })
    .await
}

#[tauri::command]
pub async fn offsite_save_target(app: AppHandle, kind: TargetKind, input: TargetInput) -> Result<()> {
    blocking(move || {
        let vault = standalone_vault(&app)?;
        let was_enabled = config::load_target(kind)?.is_some_and(|t| t.enabled);
        let moved = config::save_target(kind, input)?;
        let status = run::read_status(&vault, kind, &now_text())?;
        // A new place has no copy yet; otherwise only the error is outdated.
        let next = if moved { Status::default() } else { Status { error: None, error_at: None, ..status } };
        // While switched off nothing was expected, so waiting starts now.
        let pending_since = next.pending_since.clone().filter(|_| was_enabled);
        run::write_status(&vault, kind, &Status { pending_since, ..next })
    })
    .await
}

#[tauri::command]
pub async fn offsite_test(app: AppHandle, kind: TargetKind, input: TargetInput) -> Result<()> {
    blocking(move || {
        standalone_vault(&app)?;
        let _busy = reserve()?;
        let target = config::resolve(kind, input, config::load_target(kind)?)?;
        let tmp = TempDir::new(folder(&app, "test")?)?;
        run::test_target(target.open()?.as_mut(), &tmp)
    })
    .await
}

/// `manual` copies to every enabled target, otherwise only to those that miss
/// something. Returns whether anything was tried.
#[tauri::command]
pub async fn offsite_run(app: AppHandle, manual: bool) -> Result<bool> {
    blocking(move || {
        let _busy = reserve()?;
        let vault = standalone_vault(&app)?;
        let mut due = Vec::new();
        for kind in TargetKind::ALL {
            let enabled = config::load_target(kind)?.is_some_and(|t| t.enabled);
            if enabled && (manual || run::read_status(&vault, kind, &now_text())?.pending_since.is_some()) {
                due.push(kind);
            }
        }
        if due.is_empty() {
            return Ok(false);
        }
        let passphrase = config::load_passphrase()?
            .ok_or_else(|| OffsiteError::new("Es ist keine Passphrase für die Verschlüsselung gespeichert."))?;
        let device = config::load_or_create_device()?;
        let tmp = TempDir::new(folder(&app, "run")?)?;
        let job = Job {
            vault: &vault,
            tmp: &tmp,
            device: &device,
            passphrase: &passphrase,
            now: time::OffsetDateTime::now_utc(),
        };
        run::run(&job, &due, &mut |kind| {
            config::load_target(kind)?.ok_or_else(|| OffsiteError::new("Das Ziel ist nicht eingerichtet."))?.open()
        })?;
        Ok(true)
    })
    .await
}

#[derive(Serialize)]
pub struct RemoteBackup {
    name: String,
    device: String,
    /// Tells two devices with the same name apart.
    id: String,
    stamp: String,
    size: Option<u64>,
}

/// Finished app backups at a target, newest first.
#[tauri::command]
pub async fn offsite_list(app: AppHandle, kind: TargetKind, input: TargetInput) -> Result<Vec<RemoteBackup>> {
    blocking(move || {
        standalone_vault(&app)?;
        let target = config::resolve(kind, input, config::load_target(kind)?)?;
        let mut found: Vec<RemoteBackup> = target
            .open()?
            .list()?
            .into_iter()
            .filter_map(|file| {
                let parsed = name::parse(&file.name).filter(|p| !p.partial)?;
                Some(RemoteBackup {
                    name: file.name,
                    device: parsed.device,
                    id: parsed.id,
                    stamp: parsed.stamp,
                    size: file.size,
                })
            })
            .collect();
        found.sort_by(|a, b| b.stamp.cmp(&a.stamp));
        Ok(found)
    })
    .await
}

/// The size comes from the NAS, so it must not lift the app's own limit.
fn download_limit(reported: Option<u64>) -> Result<u64> {
    match reported {
        Some(size) if size > MAX_DOWNLOAD => {
            Err(OffsiteError::new("Diese Sicherung ist größer als 4 GB und lässt sich nicht laden."))
        }
        size => Ok(size.unwrap_or(MAX_DOWNLOAD)),
    }
}

/// Downloads a backup for backup_info and backup_restore; returns its path.
#[tauri::command]
pub async fn offsite_fetch(app: AppHandle, kind: TargetKind, input: TargetInput, name: String) -> Result<String> {
    blocking(move || {
        standalone_vault(&app)?;
        if name::parse(&name).is_none_or(|p| p.partial) {
            return Err(OffsiteError::new("Das ist keine Sicherung einer LiVault-App."));
        }
        let target = config::resolve(kind, input, config::load_target(kind)?)?;
        let mut store = target.open()?;
        let size = store
            .list()?
            .into_iter()
            .find(|f| f.name == name)
            .ok_or_else(|| OffsiteError::new("Diese Sicherung gibt es auf dem NAS nicht mehr."))?
            .size;
        let tmp = TempDir::new(folder(&app, "restore")?)?;
        let file = tmp.file("backup.db");
        store.get(&name, download_limit(size)?, &file)?;
        // Needed until the restore is done or cancelled, see offsite_discard.
        std::mem::forget(tmp);
        Ok(file.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub async fn offsite_discard(app: AppHandle) -> Result<()> {
    blocking(move || {
        let _ = std::fs::remove_dir_all(folder(&app, "restore")?);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_nas_cannot_raise_the_download_limit() {
        assert_eq!(download_limit(Some(1000)).ok(), Some(1000));
        assert_eq!(download_limit(None).ok(), Some(MAX_DOWNLOAD));
        assert_eq!(download_limit(Some(MAX_DOWNLOAD)).ok(), Some(MAX_DOWNLOAD));
        assert!(download_limit(Some(MAX_DOWNLOAD + 1)).is_err());
        assert!(download_limit(Some(u64::MAX)).is_err());
    }

    #[test]
    fn a_restore_waits_for_connections_and_keeps_new_ones_out() {
        let open = || open_guarded(|| Ok(Connection::open_in_memory().expect("memory")));
        let vault = open().expect("free");
        let (sent, received) = std::sync::mpsc::channel();
        let restore = std::thread::spawn(move || {
            let guard = block_vault();
            sent.send(()).expect("send");
            std::thread::sleep(std::time::Duration::from_millis(300));
            drop(guard);
        });
        let wait = std::time::Duration::from_millis(150);
        assert!(received.recv_timeout(wait).is_err(), "the connection is still open");
        drop(vault);
        received.recv_timeout(std::time::Duration::from_secs(5)).expect("restore starts");
        let refused = open_guarded(|| panic!("must not open the file")).err().expect("restore is running");
        assert_eq!(refused.message, "Es wird gerade eine Sicherung eingespielt.");
        restore.join().expect("restore");
        assert!(open().is_ok(), "free again");
    }
}
