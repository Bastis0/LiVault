// Targets, passwords and passphrase. All of it lives in the keyring, never in
// the database: a restored backup can neither redirect copies nor bring along
// the identity of another device.

use super::smb::{SmbConfig, SmbStore};
use super::webdav::{WebdavConfig, WebdavStore};
use super::{OffsiteError, RemoteStore, Result};
use crate::secrets;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

pub const MIN_PASSPHRASE_CHARS: usize = 12;
// Windows stores at most 2560 bytes per keyring entry, two per character.
const MAX_PASSPHRASE_CHARS: usize = 256;
const MAX_PASSWORD_CHARS: usize = 128;
const MAX_CONFIG_CHARS: usize = 700;

const DEVICE: &str = "offsite_device";
const DEFAULT_NAME: &str = if cfg!(target_os = "android") {
    "Handy"
} else if cfg!(windows) {
    "Windows-PC"
} else {
    "Linux-PC"
};
const PASSPHRASE: &str = "offsite_passphrase";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TargetKind {
    Smb,
    Webdav,
}

impl TargetKind {
    pub const ALL: [TargetKind; 2] = [TargetKind::Smb, TargetKind::Webdav];

    fn secret_key(self) -> &'static str {
        match self {
            TargetKind::Smb => "offsite_smb",
            TargetKind::Webdav => "offsite_webdav",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TargetConfig {
    Smb(SmbConfig),
    Webdav(WebdavConfig),
}

impl TargetConfig {
    fn parse(kind: TargetKind, value: serde_json::Value) -> Result<Self> {
        let incomplete = |_| OffsiteError::new("Die Angaben zum Ziel sind unvollständig.");
        let config = match kind {
            TargetKind::Smb => {
                TargetConfig::Smb(serde_json::from_value::<SmbConfig>(value).map_err(incomplete)?.checked()?)
            }
            TargetKind::Webdav => {
                TargetConfig::Webdav(serde_json::from_value::<WebdavConfig>(value).map_err(incomplete)?.checked()?)
            }
        };
        let length = serde_json::to_string(&config).map_or(usize::MAX, |s| s.chars().count());
        if length > MAX_CONFIG_CHARS {
            return Err(OffsiteError::new("Die Angaben zum Ziel sind zu lang."));
        }
        Ok(config)
    }

    /// A stored password is only ever used for the place it was entered for.
    fn same_login(&self, other: &Self) -> bool {
        match (self, other) {
            (TargetConfig::Smb(a), TargetConfig::Smb(b)) => {
                a.server.eq_ignore_ascii_case(&b.server)
                    && a.share.to_lowercase() == b.share.to_lowercase()
                    && a.username == b.username
            }
            (TargetConfig::Webdav(a), TargetConfig::Webdav(b)) => a == b,
            _ => false,
        }
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Target {
    pub enabled: bool,
    pub config: TargetConfig,
    pub password: Option<String>,
    pub fingerprint: Option<String>,
}

/// What the user entered; an empty password means "keep the stored one".
#[derive(Clone, Deserialize)]
pub struct TargetInput {
    #[serde(default)]
    pub enabled: bool,
    pub config: serde_json::Value,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub fingerprint: Option<String>,
}

fn valid_fingerprint(text: &str) -> bool {
    text.len() == 95
        && text.bytes().enumerate().all(|(i, b)| match i % 3 {
            2 => b == b':',
            _ => matches!(b, b'0'..=b'9' | b'A'..=b'F'),
        })
}

/// Combines the input with what is stored for the same login.
pub fn resolve(kind: TargetKind, input: TargetInput, stored: Option<Target>) -> Result<Target> {
    let config = TargetConfig::parse(kind, input.config)?;
    let known = stored.filter(|s| s.config.same_login(&config));
    let entered = input.password.filter(|p| !p.is_empty());
    if entered.as_ref().is_some_and(|p| p.chars().count() > MAX_PASSWORD_CHARS) {
        return Err(OffsiteError::new(format!("Das Kennwort darf höchstens {MAX_PASSWORD_CHARS} Zeichen haben.")));
    }
    Ok(Target {
        enabled: input.enabled,
        config,
        password: entered.or_else(|| known.as_ref().and_then(|k| k.password.clone())),
        fingerprint: input
            .fingerprint
            .filter(|f| valid_fingerprint(f))
            .or_else(|| known.and_then(|k| k.fingerprint)),
    })
}

impl Target {
    pub fn open(&self) -> Result<Box<dyn RemoteStore>> {
        let password =
            self.password.as_deref().ok_or_else(|| OffsiteError::new("Bitte das Kennwort für das NAS eingeben."))?;
        Ok(match &self.config {
            TargetConfig::Smb(config) => Box::new(SmbStore::connect(config, password)?),
            TargetConfig::Webdav(config) => Box::new(WebdavStore::new(config, password, self.fingerprint.clone())?),
        })
    }
}

fn keyring_error(_: String) -> OffsiteError {
    OffsiteError::new(
        "Der Schlüsselbund dieses Geräts ist nicht verfügbar. Ohne ihn kann die App das NAS-Kennwort nicht sicher speichern.",
    )
}

fn read<T: DeserializeOwned>(key: &str) -> Result<Option<T>> {
    let text = secrets::get_secret(key).map_err(keyring_error)?;
    // Unreadable content counts as "not set up"; the user enters it again.
    Ok(text.and_then(|t| serde_json::from_str(&t).ok()))
}

fn write<T: Serialize>(key: &str, value: &T) -> Result<()> {
    let text = serde_json::to_string(value).map_err(|_| OffsiteError::new("Die Angaben ließen sich nicht speichern."))?;
    secrets::set_secret(key, &text).map_err(keyring_error)
}

pub fn load_target(kind: TargetKind) -> Result<Option<Target>> {
    read(kind.secret_key())
}

/// Checks and stores a target. Returns true when the place changed, so that
/// its copies start over.
pub fn save_target(kind: TargetKind, input: TargetInput) -> Result<bool> {
    let stored = load_target(kind)?;
    let target = resolve(kind, input, stored.clone())?;
    if target.enabled && load_passphrase()?.is_none() {
        return Err(OffsiteError::new("Bitte zuerst eine Passphrase für die Verschlüsselung festlegen."));
    }
    if target.enabled && target.password.is_none() {
        return Err(OffsiteError::new("Bitte das Kennwort für das NAS eingeben."));
    }
    write(kind.secret_key(), &target)?;
    Ok(stored.is_none_or(|s| s.config != target.config))
}

pub fn load_passphrase() -> Result<Option<String>> {
    secrets::get_secret(PASSPHRASE).map_err(keyring_error)
}

pub fn save_passphrase(passphrase: &str) -> Result<()> {
    if passphrase.trim().chars().count() < MIN_PASSPHRASE_CHARS {
        return Err(OffsiteError::new(format!("Die Passphrase braucht mindestens {MIN_PASSPHRASE_CHARS} Zeichen.")));
    }
    if passphrase.chars().count() > MAX_PASSPHRASE_CHARS {
        return Err(OffsiteError::new(format!("Die Passphrase darf höchstens {MAX_PASSPHRASE_CHARS} Zeichen haben.")));
    }
    secrets::set_secret(PASSPHRASE, passphrase).map_err(keyring_error)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Device {
    /// Random, part of the file names; decides which files this device cleans up.
    pub id: String,
    pub name: String,
}

pub fn load_or_create_device() -> Result<Device> {
    if let Some(device) = read(DEVICE)? {
        return Ok(device);
    }
    let name = secrets::get_secret("device_name").ok().flatten().unwrap_or_else(|| DEFAULT_NAME.to_string());
    let device = Device { id: format!("{:08x}", rand::random::<u32>()), name };
    write(DEVICE, &device)?;
    Ok(device)
}

pub fn save_device_name(name: &str) -> Result<()> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 60 || name.chars().any(char::is_control) {
        return Err(OffsiteError::new("Bitte einen Gerätenamen mit höchstens 60 Zeichen angeben."));
    }
    let device = load_or_create_device()?;
    write(DEVICE, &Device { name: name.to_string(), ..device })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn input(config: serde_json::Value, password: Option<&str>, enabled: bool) -> TargetInput {
        TargetInput { enabled, config, password: password.map(str::to_string), fingerprint: None }
    }

    #[test]
    fn a_password_is_bound_to_its_login() {
        let smb = |server: &str, folder: &str, user: &str| {
            json!({ "server": server, "share": "home", "folder": folder, "username": user })
        };
        let stored = resolve(TargetKind::Smb, input(smb("nas", "a", "ben"), Some("geheim"), true), None).expect("first");
        let reuse = |config| resolve(TargetKind::Smb, input(config, None, true), Some(stored.clone())).expect("ok").password;
        assert_eq!(reuse(smb("NAS", "anderer", "ben")).as_deref(), Some("geheim"));
        assert_eq!(reuse(smb("boese", "a", "ben")), None);
        assert_eq!(reuse(smb("nas", "a", "eva")), None);

        let print = "AB:".repeat(31) + "AB";
        let dav = |url: &str| json!({ "url": url, "username": "ben" });
        let mut first = input(dav("https://nas/a"), Some("geheim"), true);
        first.fingerprint = Some(print.clone());
        let stored = resolve(TargetKind::Webdav, first, None).expect("webdav");
        let same = resolve(TargetKind::Webdav, input(dav("https://nas/a/"), Some(""), true), Some(stored.clone())).expect("same");
        assert_eq!((same.password.as_deref(), same.fingerprint), (Some("geheim"), Some(print)));
        let moved = resolve(TargetKind::Webdav, input(dav("https://boese/a"), None, true), Some(stored)).expect("moved");
        assert_eq!((moved.password, moved.fingerprint), (None, None));
    }

    /// One test, because the mock keyring is shared by the whole process.
    #[test]
    fn stores_and_requires_what_a_copy_needs() {
        std::env::set_var("LIVAULT_MOCK_KEYRING", "1");
        let config = json!({ "server": "nas", "share": "home", "folder": "", "username": "ben" });
        assert!(save_target(TargetKind::Smb, input(config.clone(), Some("pw"), true)).is_err(), "no passphrase yet");
        assert!(save_passphrase("zu kurz").is_err());
        assert!(save_passphrase("            ").is_err());
        save_passphrase("lang genug fürs NAS").expect("passphrase");
        assert!(save_target(TargetKind::Smb, input(config.clone(), None, true)).is_err(), "no password");
        assert!(save_target(TargetKind::Smb, input(config.clone(), Some("pw"), true)).expect("new place"));
        assert!(!save_target(TargetKind::Smb, input(config, None, false)).expect("same place"));
        let saved = load_target(TargetKind::Smb).expect("read").expect("present");
        assert_eq!((saved.enabled, saved.password.as_deref()), (false, Some("pw")));

        let device = load_or_create_device().expect("device");
        save_device_name("  Büro-PC ").expect("rename");
        let renamed = load_or_create_device().expect("device");
        assert_eq!((renamed.id, renamed.name.as_str()), (device.id, "Büro-PC"));
    }
}
