// One backup run: export once, copy to every due target, remember per target
// which state of the data it holds.

use super::config::{Device, TargetKind};
use super::{local_file_error, name, retention, OffsiteError, RemoteFile, RemoteStore, Result};
use crate::backup;
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// Written by triggers, see clients/core/src/schema.ts.
const CHANGE_COUNT_KEY: &str = "local_change_count";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Status {
    /// Change counter of the data in the last good copy.
    pub saved_count: Option<i64>,
    pub saved_at: Option<String>,
    pub error: Option<String>,
    pub error_at: Option<String>,
    /// Since when there is something this target does not have.
    pub pending_since: Option<String>,
}

fn database_error(_: impl std::fmt::Display) -> OffsiteError {
    OffsiteError::new("Die Datenbank auf diesem Gerät ist gerade nicht lesbar.")
}

fn status_key(kind: TargetKind) -> &'static str {
    match kind {
        TargetKind::Smb => "offsite_status_smb",
        TargetKind::Webdav => "offsite_status_webdav",
    }
}

fn state_value(vault: &Connection, key: &str) -> Result<Option<String>> {
    vault
        .query_row("SELECT value FROM sync_state WHERE key = ?1", [key], |r| r.get::<_, Option<String>>(0))
        .optional()
        .map(Option::flatten)
        .map_err(database_error)
}

pub fn change_count(vault: &Connection) -> Result<i64> {
    Ok(state_value(vault, CHANGE_COUNT_KEY)?.and_then(|v| v.parse().ok()).unwrap_or(0))
}

pub fn write_status(vault: &Connection, kind: TargetKind, status: &Status) -> Result<()> {
    let text = serde_json::to_string(status).map_err(database_error)?;
    vault
        .execute(
            "INSERT INTO sync_state (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [status_key(kind), text.as_str()],
        )
        .map(|_| ())
        .map_err(database_error)
}

/// The stored status, with `pending_since` brought up to date.
pub fn read_status(vault: &Connection, kind: TargetKind, now: &str) -> Result<Status> {
    let mut status: Status =
        state_value(vault, status_key(kind))?.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let (own, _) = backup::own_entries(vault).map_err(database_error)?;
    let pending = own > 0 && status.saved_count != Some(change_count(vault)?);
    if pending != status.pending_since.is_some() {
        status.pending_since = pending.then(|| now.to_string());
        write_status(vault, kind, &status)?;
    }
    Ok(status)
}

/// A folder for temporary files that is empty at the start and gone at the end.
pub struct TempDir(PathBuf);

impl TempDir {
    pub fn new(path: PathBuf) -> Result<Self> {
        // Left over when the app was closed in the middle of a run.
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).map_err(local_file_error)?;
        Ok(Self(path))
    }

    pub fn file(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn sha256(path: &Path) -> Result<Vec<u8>> {
    let mut file = std::fs::File::open(path).map_err(local_file_error)?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).map_err(local_file_error)?;
    Ok(hash.finalize().to_vec())
}

/// Uploads and reads back; the file is known to be complete afterwards.
fn put_verified(store: &mut dyn RemoteStore, tmp: &TempDir, file: &Path, name: &str) -> Result<()> {
    let size = std::fs::metadata(file).map_err(local_file_error)?.len();
    let check = tmp.file("check");
    let result = store.put(file, name).and_then(|()| store.get(name, size, &check)).and_then(|()| {
        if sha256(file)? == sha256(&check)? {
            Ok(())
        } else {
            Err(OffsiteError::new("Die Datei kam auf dem NAS nicht unverändert an."))
        }
    });
    let _ = std::fs::remove_file(&check);
    if result.is_err() {
        // The first error matters, not the one from cleaning up.
        let _ = store.remove(name);
    }
    result
}

/// Writes, reads and deletes a small file.
pub fn test_target(store: &mut dyn RemoteStore, tmp: &TempDir) -> Result<()> {
    let file = tmp.file("probe");
    std::fs::write(&file, rand::random::<[u8; 32]>()).map_err(local_file_error)?;
    store.list()?;
    let name = format!("livault-test-{:08x}", rand::random::<u32>());
    put_verified(store, tmp, &file, &name)?;
    store.remove(&name)
}

fn copy_to(store: &mut dyn RemoteStore, tmp: &TempDir, file: &Path, device: &Device, stamp: &str) -> Result<()> {
    let target = format!("livault-app-{}-{}-{stamp}.db", name::device_slug(&device.name), device.id);
    let partial = format!("{target}.partial");
    let before: Vec<String> = store.list()?.into_iter().map(|f: RemoteFile| f.name).collect();
    put_verified(store, tmp, file, &partial)?;
    if let Err(e) = store.rename(&partial, &target) {
        let _ = store.remove(&partial);
        return Err(e);
    }

    // The copy is good from here on; trouble with old files does not change that.
    let leftovers =
        before.iter().filter(|n| name::parse(n).is_some_and(|p| p.partial && p.id == device.id)).cloned();
    let mut complete = before.clone();
    complete.push(target.clone());
    for old in leftovers.chain(retention::expired(&complete, &device.id, &target)) {
        if let Err(e) = store.remove(&old) {
            log::warn!("old offsite backup could not be removed: {}", e.message);
        }
    }
    Ok(())
}

pub struct Job<'a> {
    pub vault: &'a Connection,
    pub tmp: &'a TempDir,
    pub device: &'a Device,
    pub passphrase: &'a str,
    pub now: time::OffsetDateTime,
}

fn stamp_of(t: time::OffsetDateTime) -> String {
    format!(
        "{:04}-{:02}-{:02}T{:02}-{:02}-{:02}-{:03}Z",
        t.year(), t.month() as u8, t.day(), t.hour(), t.minute(), t.second(), t.millisecond()
    )
}

/// Copies the current data to the given targets. A failing target does not stop
/// the others; the outcome is in their status.
pub fn run(
    job: &Job<'_>,
    targets: &[TargetKind],
    open: &mut dyn FnMut(TargetKind) -> Result<Box<dyn RemoteStore>>,
) -> Result<()> {
    let standalone = || {
        backup::ensure_standalone(job.vault)
            .map_err(|_| OffsiteError::new("Mit verbundenem Server ist die Sicherung gesperrt."))
    };
    standalone()?;
    if backup::own_entries(job.vault).map_err(database_error)?.0 == 0 {
        return Err(OffsiteError::new("Es gibt keine eigenen Einträge zu sichern."));
    }
    // Read before the export: a change in between is then copied once more
    // instead of being taken for saved.
    let count = change_count(job.vault)?;
    let file = job.tmp.file("export.db");
    backup::export_to(job.vault, &file, job.passphrase, backup::BACKUP_FORMAT_VALUE)
        .map_err(|_| OffsiteError::new("Die Sicherung ließ sich auf diesem Gerät nicht erstellen."))?;

    let now = job.now.format(&time::format_description::well_known::Rfc3339).map_err(database_error)?;
    for &kind in targets {
        // A server may have been connected while the other target was copied.
        standalone()?;
        let result = open(kind).and_then(|mut s| copy_to(s.as_mut(), job.tmp, &file, job.device, &stamp_of(job.now)));
        let mut status = read_status(job.vault, kind, &now)?;
        match result {
            Ok(()) => {
                status = Status { saved_count: Some(count), saved_at: Some(now.clone()), ..Default::default() };
                write_status(job.vault, kind, &status)?;
                // Something may have changed during the transfer.
                read_status(job.vault, kind, &now)?;
            }
            Err(e) => {
                status.error = Some(e.message);
                status.error_at = Some(now.clone());
                write_status(job.vault, kind, &status)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::BTreeMap;
    use std::rc::Rc;

    const NOW: &str = "2026-12-23T10:15:00Z";
    const PASSPHRASE: &str = "lang genug fürs NAS";

    #[derive(Default)]
    struct Nas {
        files: BTreeMap<String, Vec<u8>>,
        damage: bool,
        fail_rename: bool,
    }

    struct Fake {
        nas: Rc<RefCell<Nas>>,
        on_put: Option<Box<dyn Fn()>>,
    }

    impl RemoteStore for Fake {
        fn list(&mut self) -> Result<Vec<RemoteFile>> {
            Ok(self.nas.borrow().files.iter().map(|(n, c)| RemoteFile { name: n.clone(), size: Some(c.len() as u64) }).collect())
        }
        fn put(&mut self, local: &Path, name: &str) -> Result<()> {
            let mut bytes = std::fs::read(local).expect("local");
            let mut nas = self.nas.borrow_mut();
            if nas.damage {
                bytes[10] ^= 1;
            }
            nas.files.insert(name.into(), bytes);
            if let Some(hook) = &self.on_put {
                hook();
            }
            Ok(())
        }
        fn get(&mut self, name: &str, _max: u64, local: &Path) -> Result<()> {
            std::fs::write(local, &self.nas.borrow().files[name]).map_err(local_file_error)
        }
        fn rename(&mut self, from: &str, to: &str) -> Result<()> {
            let mut nas = self.nas.borrow_mut();
            if nas.fail_rename {
                return Err(OffsiteError::new("umbenennen geht nicht"));
            }
            let bytes = nas.files.remove(from).expect("partial");
            nas.files.insert(to.into(), bytes);
            Ok(())
        }
        fn remove(&mut self, name: &str) -> Result<()> {
            self.nas.borrow_mut().files.remove(name);
            Ok(())
        }
    }

    struct Setup {
        dir: tempfile::TempDir,
        vault: Connection,
        device: Device,
    }

    fn setup() -> Setup {
        let dir = tempfile::tempdir().expect("tempdir");
        let vault = Connection::open(dir.path().join("vault.db")).expect("vault");
        vault
            .execute_batch(
                "CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
                 CREATE TABLE licenses (uuid TEXT, server_id INTEGER, base_revision INTEGER NOT NULL DEFAULT 0,
                   deleted INTEGER NOT NULL DEFAULT 0);
                 INSERT INTO licenses (uuid) VALUES ('eigen');
                 INSERT INTO sync_state VALUES ('local_change_count', '5');",
            )
            .expect("schema");
        Setup { dir, vault, device: Device { id: "0a1b2c3d".into(), name: "Büro PC".into() } }
    }

    impl Setup {
        fn run(&self, targets: &[TargetKind], open: &mut dyn FnMut(TargetKind) -> Result<Box<dyn RemoteStore>>) -> Result<()> {
            let tmp = TempDir::new(self.dir.path().join("tmp")).expect("tmp");
            let now = time::macros::datetime!(2026-12-23 10:15 UTC);
            run(&Job { vault: &self.vault, tmp: &tmp, device: &self.device, passphrase: PASSPHRASE, now }, targets, open)
        }
        fn status(&self, kind: TargetKind) -> Status {
            read_status(&self.vault, kind, NOW).expect("status")
        }
    }

    fn fake(nas: &Rc<RefCell<Nas>>) -> Result<Box<dyn RemoteStore>> {
        Ok(Box::new(Fake { nas: nas.clone(), on_put: None }))
    }

    #[test]
    fn copies_and_cleans_up_only_its_own_leftovers() {
        let s = setup();
        let nas = Rc::new(RefCell::new(Nas::default()));
        let own = "livault-app-Alt-0a1b2c3d-2026-12-01T10-15-00-000Z.db.partial";
        let foreign = "livault-app-Alt-ffffffff-2026-12-01T10-15-00-000Z.db.partial";
        for n in [own, foreign] {
            nas.borrow_mut().files.insert(n.into(), vec![1]);
        }
        assert!(s.status(TargetKind::Smb).pending_since.is_some());
        s.run(&[TargetKind::Smb], &mut |_| fake(&nas)).expect("run");

        let name = "livault-app-Buero-PC-0a1b2c3d-2026-12-23T10-15-00-000Z.db";
        assert_eq!(nas.borrow().files.keys().map(String::as_str).collect::<Vec<_>>(), [foreign, name]);
        let copy = s.dir.path().join("copy.db");
        std::fs::write(&copy, &nas.borrow().files[name]).expect("copy");
        assert_eq!(backup::validate_backup(&copy, PASSPHRASE).expect("opens").entries, 1);
        let status = s.status(TargetKind::Smb);
        assert_eq!((status.saved_count, status.pending_since, status.error), (Some(5), None, None));
        assert!(!s.dir.path().join("tmp").exists(), "no temporary files stay");
    }

    #[test]
    fn a_change_during_the_transfer_stays_pending() {
        let s = setup();
        let nas = Rc::new(RefCell::new(Nas::default()));
        let path = s.dir.path().join("vault.db");
        s.run(&[TargetKind::Smb], &mut |_| {
            let path = path.clone();
            let change = move || {
                Connection::open(&path)
                    .and_then(|c| c.execute("UPDATE sync_state SET value = '6' WHERE key = 'local_change_count'", []))
                    .expect("change");
            };
            Ok(Box::new(Fake { nas: nas.clone(), on_put: Some(Box::new(change)) }))
        })
        .expect("run");
        let status = s.status(TargetKind::Smb);
        assert_eq!(status.saved_count, Some(5));
        assert!(status.pending_since.is_some());
    }

    #[test]
    fn a_bad_copy_never_counts() {
        for (damage, fail_rename) in [(true, false), (false, true)] {
            let s = setup();
            let nas = Rc::new(RefCell::new(Nas { damage, fail_rename, ..Default::default() }));
            s.run(&[TargetKind::Smb], &mut |_| fake(&nas)).expect("run");
            let status = s.status(TargetKind::Smb);
            assert!(status.error.is_some() && status.saved_at.is_none() && status.pending_since.is_some());
            assert!(nas.borrow().files.is_empty(), "the unusable file is removed");
        }
    }

    #[test]
    fn one_target_down_does_not_stop_the_other() {
        let s = setup();
        let nas = Rc::new(RefCell::new(Nas::default()));
        s.run(&TargetKind::ALL, &mut |kind| match kind {
            TargetKind::Smb => Err(OffsiteError::new("Das NAS ist nicht erreichbar.")),
            TargetKind::Webdav => fake(&nas),
        })
        .expect("run");
        assert_eq!(s.status(TargetKind::Smb).error.as_deref(), Some("Das NAS ist nicht erreichbar."));
        assert!(s.status(TargetKind::Webdav).saved_at.is_some());
    }

    #[test]
    fn nothing_leaves_an_empty_or_connected_app() {
        let s = setup();
        let mut never = |_| -> Result<Box<dyn RemoteStore>> { panic!("must not connect") };
        s.vault.execute("INSERT INTO sync_state VALUES ('server_url', 'https://x')", []).expect("connect");
        s.run(&TargetKind::ALL, &mut never).expect_err("connected");
        s.vault.execute("DELETE FROM sync_state WHERE key = 'server_url'", []).expect("disconnect");
        s.vault.execute("UPDATE licenses SET base_revision = 1", []).expect("synced");
        s.run(&TargetKind::ALL, &mut never).expect_err("only server entries");
        assert_eq!(s.status(TargetKind::Smb).pending_since, None);
    }

    #[test]
    fn the_connection_test_leaves_nothing_behind() {
        let nas = Rc::new(RefCell::new(Nas::default()));
        let dir = tempfile::tempdir().expect("tempdir");
        let tmp = TempDir::new(dir.path().join("t")).expect("tmp");
        test_target(fake(&nas).expect("store").as_mut(), &tmp).expect("ok");
        nas.borrow_mut().damage = true;
        test_target(fake(&nas).expect("store").as_mut(), &tmp).expect_err("damaged");
        assert!(nas.borrow().files.is_empty());
    }
}
