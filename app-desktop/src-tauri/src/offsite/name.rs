// File names of the app backups: livault-app-<device>-<id>-<timestamp>.db
// Only names that match exactly are ever listed, fetched or deleted.

const PREFIX: &str = "livault-app-";
const PARTIAL: &str = ".partial";
const STAMP_PATTERN: &str = "dddd-dd-ddTdd-dd-dd-dddZ";
const ID_LEN: usize = 8;
const DEVICE_MAX: usize = 30;

#[derive(Debug, Clone, PartialEq)]
pub struct BackupName {
    pub device: String,
    /// Random per installation, keeps two devices with the same name apart.
    pub id: String,
    /// UTC, sorts by time.
    pub stamp: String,
    pub partial: bool,
}

fn valid_id(id: &str) -> bool {
    id.len() == ID_LEN && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn valid_device(device: &str) -> bool {
    (1..=DEVICE_MAX).contains(&device.len())
        && device.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn valid_stamp(stamp: &str) -> bool {
    stamp.len() == STAMP_PATTERN.len()
        && stamp.bytes().zip(STAMP_PATTERN.bytes()).all(|(b, p)| match p {
            b'd' => b.is_ascii_digit(),
            _ => b == p,
        })
}

/// None for every file that is not a backup of a LiVault app.
pub fn parse(name: &str) -> Option<BackupName> {
    let (rest, partial) = match name.strip_suffix(PARTIAL) {
        Some(rest) => (rest, true),
        None => (name, false),
    };
    let rest = rest.strip_prefix(PREFIX)?.strip_suffix(".db")?;
    if !rest.is_ascii() || rest.len() < STAMP_PATTERN.len() + ID_LEN + 3 {
        return None;
    }
    let (rest, stamp) = rest.split_at(rest.len() - STAMP_PATTERN.len());
    let (device, id) = rest.strip_suffix('-')?.rsplit_once('-')?;
    (valid_stamp(stamp) && valid_id(id) && valid_device(device)).then(|| BackupName {
        device: device.to_string(),
        id: id.to_string(),
        stamp: stamp.to_string(),
        partial,
    })
}

/// Turns a free device name into the part used in file names.
pub fn device_slug(device: &str) -> String {
    let mut out = String::new();
    for c in device.chars() {
        let part = match c {
            'ä' => "ae",
            'ö' => "oe",
            'ü' => "ue",
            'Ä' => "Ae",
            'Ö' => "Oe",
            'Ü' => "Ue",
            'ß' => "ss",
            _ if c.is_ascii_alphanumeric() => {
                out.push(c);
                continue;
            }
            _ if out.ends_with('-') => "",
            _ => "-",
        };
        out.push_str(part);
    }
    out.truncate(DEVICE_MAX);
    let slug = out.trim_matches('-');
    if slug.is_empty() { "Geraet".to_string() } else { slug.to_string() }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOOD: &str = "livault-app-Mein-Handy-0a1b2c3d-2026-12-23T10-15-00-123Z.db";

    #[test]
    fn reads_own_names() {
        let name = parse(GOOD).expect("valid");
        assert_eq!((name.device.as_str(), name.id.as_str(), name.partial), ("Mein-Handy", "0a1b2c3d", false));
        assert_eq!(name.stamp, "2026-12-23T10-15-00-123Z");
        assert!(parse(&format!("{GOOD}.partial")).expect("partial").partial);
    }

    #[test]
    fn ignores_everything_else() {
        for name in [
            "",
            "livault-app-.db",
            "livault-2026-12-23T10-15-00-123Z.lvbackup",
            "livault-app-0a1b2c3d-2026-12-23T10-15-00-123Z.db",
            "livault-app-x-0A1B2C3D-2026-12-23T10-15-00-123Z.db",
            "livault-app-x-0a1b2c3d-2026-12-23T10-15-00-123Z.db.bak",
            "livault-app-../x-0a1b2c3d-2026-12-23T10-15-00-123Z.db",
            "livault-app-a\\b-0a1b2c3d-2026-12-23T10-15-00-123Z.db",
            "livault-app-ü-0a1b2c3d-2026-12-23T10-15-00-123Z.db",
            "../livault-app-x-0a1b2c3d-2026-12-23T10-15-00-123Z.db",
            "livault-app-x-0a1b2c3d-2026-12-23 10-15-00-123Z.db",
        ] {
            assert_eq!(parse(name), None, "{name}");
        }
    }

    #[test]
    fn device_slugs_are_always_valid() {
        assert_eq!(device_slug("Bü ro / PC"), "Bue-ro-PC");
        for device in ["", "///", "日本", "a", &"lang ".repeat(30), "-x-"] {
            assert!(valid_device(&device_slug(device)), "{device}");
        }
    }
}
