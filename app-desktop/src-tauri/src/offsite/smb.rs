// Windows share (SMB 3.0 and later).

use super::{local_file_error, name, OffsiteError, RemoteFile, RemoteStore, Result};
use serde::{Deserialize, Serialize};
use smb2::{ClientConfig, ErrorKind, SmbClient, Tree};
use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const CHUNK: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmbConfig {
    pub server: String,
    pub share: String,
    #[serde(default)]
    pub folder: String,
    pub username: String,
}

fn valid_server(server: &str) -> bool {
    let edge = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric());
    server.len() <= 253
        && edge(server.chars().next())
        && edge(server.chars().last())
        && server.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
}

fn valid_name(name: &str) -> bool {
    let word = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
    name.chars().count() <= 100
        && name.chars().next().is_some_and(word)
        && name.chars().all(|c| word(c) || matches!(c, ' ' | '.' | '-'))
        && !name.ends_with('.')
}

impl SmbConfig {
    /// Same rules as for the server's own copy (app/server/offsite/smb.ts).
    pub fn checked(self) -> Result<Self> {
        let slash = |c: char| c == '/' || c == '\\';
        let server = self.server.trim().trim_start_matches(slash).to_string();
        let share = self.share.trim().trim_matches(slash).to_string();
        let parts: Vec<&str> = self.folder.trim().split(slash).filter(|p| !p.is_empty()).collect();
        let username = self.username.trim().to_string();
        if !valid_server(&server) {
            return Err(OffsiteError::new("Bitte einen gültigen Servernamen oder eine IP-Adresse angeben."));
        }
        if !valid_name(&share) {
            return Err(OffsiteError::new("Der Name der Freigabe fehlt oder enthält unzulässige Zeichen."));
        }
        if !parts.iter().all(|part| valid_name(part)) {
            return Err(OffsiteError::new("Der Ordner enthält unzulässige Zeichen."));
        }
        if username.is_empty() || username.chars().any(char::is_control) {
            return Err(OffsiteError::new("Bitte einen Benutzernamen angeben."));
        }
        Ok(Self { folder: parts.join("/"), server, share, username })
    }
}

fn describe(e: &smb2::Error) -> OffsiteError {
    let status = e.status().map(|s| s.to_string().trim_start_matches("STATUS_").to_string());
    let text = match (e.kind(), status.as_deref()) {
        (_, Some("BAD_NETWORK_NAME")) => "Die Freigabe gibt es auf dem NAS nicht.",
        (_, Some("MEDIA_WRITE_PROTECTED")) | (ErrorKind::AccessDenied, _) => {
            "Der NAS-Benutzer darf in diesem Ordner nicht schreiben."
        }
        (ErrorKind::AuthRequired | ErrorKind::GuestSessionRefused, _) => {
            "Anmeldung am NAS abgelehnt. Benutzername und Kennwort prüfen."
        }
        (ErrorKind::NotFound | ErrorKind::NotADirectory, _) => {
            "Der Ordner oder die Datei wurde auf dem NAS nicht gefunden."
        }
        (ErrorKind::DiskFull, _) => "Auf dem NAS ist kein Platz mehr.",
        (ErrorKind::TimedOut, _) => "Das NAS antwortet nicht (Zeitüberschreitung).",
        (ErrorKind::ConnectionLost | ErrorKind::HostLookupFailed | ErrorKind::Io, _) => {
            "Das NAS ist nicht erreichbar."
        }
        (ErrorKind::SignatureInvalid | ErrorKind::NegotiateValidationFailed, _) => {
            "Die Verbindung zum NAS wurde unterwegs verändert und deshalb abgebrochen."
        }
        _ => "Die Übertragung per SMB ist fehlgeschlagen.",
    };
    OffsiteError::new(match status {
        Some(status) => format!("{text} ({status})"),
        None => text.to_string(),
    })
}

pub struct SmbStore {
    runtime: tokio::runtime::Runtime,
    client: SmbClient,
    tree: Tree,
    folder: String,
}

impl SmbStore {
    pub fn connect(config: &SmbConfig, password: &str) -> Result<Self> {
        Self::connect_to(config, password, 445)
    }

    /// The port is only different in tests.
    pub fn connect_to(config: &SmbConfig, password: &str, port: u16) -> Result<Self> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| OffsiteError::new(format!("Die Übertragung ließ sich nicht starten ({}).", e.kind())))?;
        let (domain, username) = config.username.split_once('\\').unwrap_or(("", &config.username));
        let client_config = ClientConfig {
            addr: format!("{}:{port}", config.server),
            timeout: CONNECT_TIMEOUT,
            username: username.to_string(),
            password: password.to_string(),
            domain: domain.to_string(),
            // The files are encrypted, compressing them only costs time.
            compression: false,
            // A referral would send the login to a server the user never named.
            dfs_enabled: false,
            ..Default::default()
        };
        let (client, tree) = runtime.block_on(async {
            let mut client = SmbClient::connect(client_config).await.map_err(|e| describe(&e))?;
            let dialect = client.params().map(|p| p.dialect);
            if !dialect.is_some_and(|d| d >= smb2::types::Dialect::Smb3_0) {
                return Err(OffsiteError::new("Das NAS bietet kein SMB 3 an."));
            }
            let tree = client.connect_share(&config.share).await.map_err(|e| describe(&e))?;
            Ok((client, tree))
        })?;
        Ok(Self { runtime, client, tree, folder: config.folder.clone() })
    }

    fn path(&self, name: &str) -> String {
        if self.folder.is_empty() { name.to_string() } else { format!("{}/{name}", self.folder) }
    }
}

impl RemoteStore for SmbStore {
    fn list(&mut self) -> Result<Vec<RemoteFile>> {
        let entries = self
            .runtime
            .block_on(self.client.list_directory(&mut self.tree, &self.folder))
            .map_err(|e| describe(&e))?;
        Ok(entries
            .into_iter()
            .filter(|e| !e.is_directory && name::parse(&e.name).is_some())
            .map(|e| RemoteFile { name: e.name, size: Some(e.size) })
            .collect())
    }

    fn put(&mut self, local: &Path, name: &str) -> Result<()> {
        let path = self.path(name);
        let mut file = std::fs::File::open(local).map_err(local_file_error)?;
        self.runtime.block_on(async {
            let mut writer =
                self.client.create_file_writer(&self.tree, &path).await.map_err(|e| describe(&e))?;
            let mut buffer = vec![0u8; CHUNK];
            loop {
                let n = file.read(&mut buffer).map_err(local_file_error)?;
                if n == 0 {
                    break;
                }
                writer.write_chunk(&buffer[..n]).await.map_err(|e| describe(&e))?;
            }
            writer.finish().await.map_err(|e| describe(&e))?;
            Ok(())
        })
    }

    fn get(&mut self, name: &str, max_size: u64, local: &Path) -> Result<()> {
        let path = self.path(name);
        let mut file = std::fs::File::create(local).map_err(local_file_error)?;
        self.runtime.block_on(async {
            let mut download =
                self.client.open_file_download(&self.tree, &path).await.map_err(|e| describe(&e))?;
            let mut total = 0u64;
            while let Some(chunk) = download.next_chunk().await {
                let chunk = chunk.map_err(|e| describe(&e))?;
                total += chunk.len() as u64;
                if total > max_size {
                    return Err(OffsiteError::new("Die Datei auf dem NAS ist größer als erwartet."));
                }
                file.write_all(&chunk).map_err(local_file_error)?;
            }
            Ok(())
        })
    }

    fn rename(&mut self, from: &str, to: &str) -> Result<()> {
        let (from, to) = (self.path(from), self.path(to));
        self.runtime.block_on(self.client.rename(&self.tree, &from, &to)).map_err(|e| describe(&e))
    }

    fn remove(&mut self, name: &str) -> Result<()> {
        let path = self.path(name);
        self.runtime.block_on(self.client.delete_file(&self.tree, &path)).map_err(|e| describe(&e))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(server: &str, share: &str, folder: &str, username: &str) -> SmbConfig {
        SmbConfig {
            server: server.into(),
            share: share.into(),
            folder: folder.into(),
            username: username.into(),
        }
    }

    #[test]
    fn checks_the_settings() {
        let ok = config(" \\\\nas.local ", "/home/", "\\Büro\\LiVault/", " ben ").checked().expect("valid");
        assert_eq!(ok, config("nas.local", "home", "Büro/LiVault", "ben"));
        for bad in [
            config("", "s", "", "u"),
            config("nas:445", "s", "", "u"),
            config("nas/x", "s", "", "u"),
            config("nas", "", "", "u"),
            config("nas", "a/b", "", "u"),
            config("nas", "s", "../x", "u"),
            config("nas", "s", "a/..", "u"),
            config("nas", "s", "a:b", "u"),
            config("nas", "s", "", ""),
        ] {
            assert!(bad.clone().checked().is_err(), "{bad:?}");
        }
    }

    /// Needs a Samba: LIVAULT_TEST_SMB="port password" with the shares "backup"
    /// (folder "Ziel ordner") and "nurlesen" for the user root.
    fn samba(name: &str) -> Option<(u16, String)> {
        let value = std::env::var(name).ok()?;
        let (port, password) = value.split_once(' ')?;
        Some((port.parse().ok()?, password.to_string()))
    }

    #[test]
    fn transfers_and_explains_errors() {
        let Some((port, password)) = samba("LIVAULT_TEST_SMB") else { return };
        let good = config("127.0.0.1", "backup", "Ziel ordner", "root");
        super::super::exercise(&mut SmbStore::connect_to(&good, &password, port).expect("connect"));

        let fail = |config: &SmbConfig, password: &str| match SmbStore::connect_to(config, password, port) {
            Ok(mut store) => store.list().expect_err("must fail").message,
            Err(e) => e.message,
        };
        let wrong = fail(&good, "falsches-Kennwort");
        assert!(wrong.starts_with("Anmeldung am NAS abgelehnt"), "{wrong}");
        assert!(!wrong.contains("falsches-Kennwort"));
        let share = fail(&config("127.0.0.1", "fehlt", "", "root"), &password);
        assert!(share.starts_with("Die Freigabe gibt es"), "{share}");
        let folder = fail(&config("127.0.0.1", "backup", "fehlt", "root"), &password);
        assert!(folder.starts_with("Der Ordner oder die Datei"), "{folder}");

        let local = tempfile::NamedTempFile::new().expect("file");
        let mut read_only =
            SmbStore::connect_to(&config("127.0.0.1", "nurlesen", "", "root"), &password, port).expect("connect");
        let denied = read_only.put(local.path(), "x").expect_err("read only").message;
        assert!(denied.starts_with("Der NAS-Benutzer darf"), "{denied}");
    }

    #[test]
    fn refuses_smb_2() {
        let Some((port, password)) = samba("LIVAULT_TEST_SMB21") else { return };
        let err = SmbStore::connect_to(&config("127.0.0.1", "backup", "", "root"), &password, port)
            .err()
            .expect("must refuse");
        assert_eq!(err.message, "Das NAS bietet kein SMB 3 an.");
    }

    #[test]
    fn names_an_unreachable_nas() {
        let port = std::net::TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).expect("port").port();
        let err = SmbStore::connect_to(&config("127.0.0.1", "backup", "", "root"), "x", port).err().expect("closed");
        assert_eq!(err.message, "Das NAS ist nicht erreichbar.");
    }
}
