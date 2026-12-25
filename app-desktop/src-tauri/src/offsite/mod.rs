// Copies of the encrypted backup on a NAS, only for apps without a server.
// smb.rs, webdav.rs and name.rs know nothing about the rest of the app.

pub mod commands;
pub mod config;
pub mod name;
pub mod retention;
pub mod run;
pub mod smb;
pub mod webdav;

use serde::Serialize;
use std::path::Path;

/// A problem the user can act on. The message is shown as it is and never
/// contains a password.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OffsiteError {
    pub message: String,
    /// Set when the certificate is unknown: the user may confirm it.
    pub fingerprint: Option<String>,
}

impl OffsiteError {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), fingerprint: None }
    }
}

pub type Result<T> = std::result::Result<T, OffsiteError>;

/// Trouble with the temporary file on this device, not with the NAS.
pub(crate) fn local_file_error(e: std::io::Error) -> OffsiteError {
    OffsiteError::new(format!("Die Zwischendatei auf diesem Gerät ist nicht nutzbar ({}).", e.kind()))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RemoteFile {
    pub name: String,
    pub size: Option<u64>,
}

/// What a target has to offer. Names never contain a path, the folder is part
/// of the target's configuration.
pub trait RemoteStore {
    /// Backup files of LiVault apps in the folder, including unfinished ones.
    fn list(&mut self) -> Result<Vec<RemoteFile>>;
    fn put(&mut self, local: &Path, name: &str) -> Result<()>;
    /// Fails when the file is larger than `max_size`.
    fn get(&mut self, name: &str, max_size: u64, local: &Path) -> Result<()>;
    fn rename(&mut self, from: &str, to: &str) -> Result<()>;
    fn remove(&mut self, name: &str) -> Result<()>;
}

/// The same sequence every target has to pass, used by both test modules.
#[cfg(test)]
pub(crate) fn exercise(store: &mut dyn RemoteStore) {
    let dir = tempfile::tempdir().expect("tempdir");
    let local = dir.path().join("local.db");
    let bytes: Vec<u8> = (0..3_500_000u32).map(|i| (i % 251) as u8).collect();
    std::fs::write(&local, &bytes).expect("local file");
    let done = "livault-app-Test-Geraet-0a1b2c3d-2026-12-23T10-15-00-123Z.db";
    let partial = format!("{done}.partial");

    store.put(&local, &partial).expect("put");
    let listed = store.list().expect("list");
    assert_eq!(listed, vec![RemoteFile { name: partial.clone(), size: Some(bytes.len() as u64) }]);
    let back = dir.path().join("back.db");
    store.get(&partial, bytes.len() as u64, &back).expect("get");
    assert!(std::fs::read(&back).expect("back") == bytes, "content differs");
    store.get(&partial, 1000, &back).expect_err("larger than expected");
    store.rename(&partial, done).expect("rename");
    assert_eq!(store.list().expect("list")[0].name, done);
    store.get(&partial, 10, &back).expect_err("old name is gone");
    store.remove(done).expect("remove");
    assert_eq!(store.list().expect("list"), vec![]);
}
