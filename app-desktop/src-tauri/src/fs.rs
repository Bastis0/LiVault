// File export command: writes caller-supplied bytes (attachment content as
// base64) into the user's Downloads directory and returns the concrete target
// path. Every file name passes a sanitizer first, so a caller-supplied string
// can never reference a path outside the target directory, and an existing
// file is never overwritten (numeric suffix instead).

// On Android the Kotlin plugin writes the file (MediaStore), so the path helpers below
// are only used by tests there.
#![cfg_attr(target_os = "android", allow(dead_code))]

use base64::Engine as _;
use std::path::{Path, PathBuf};

/// Reduces a caller-supplied name to a bare file name: slashes and backslashes
/// count as directory boundaries (only the last segment survives), control
/// characters are dropped, and the dot entries are rejected.
pub fn sanitize_filename(raw: &str) -> Result<String, String> {
    let joined = raw.replace('\\', "/");
    let last = joined.rsplit('/').next().unwrap_or("");
    // Control characters (including NUL) are rejected outright, not removed.
    if last.chars().any(|c| c.is_control()) {
        return Err(format!("invalid file name: {raw:?}"));
    }
    if last.is_empty() || last == "." || last == ".." {
        return Err(format!("invalid file name: {raw:?}"));
    }
    if cfg!(windows) {
        return windows_safe_name(last).ok_or_else(|| format!("invalid file name: {raw:?}"));
    }
    Ok(last.to_string())
}

/// Device names Windows reserves, with or without an extension (`NUL.txt`).
const WINDOWS_RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Makes a bare file name safe for Windows: characters Windows forbids (`<>:"|?*`,
/// which also closes the `file.txt:stream` alternate-data-stream route) become `_`,
/// trailing dots and spaces are dropped and reserved device names get a `_` prefix.
/// Returns `None` if nothing usable remains. Pure, so it is testable on every OS.
pub fn windows_safe_name(name: &str) -> Option<String> {
    let replaced: String = name
        .chars()
        .map(|c| if "<>:\"|?*".contains(c) { '_' } else { c })
        .collect();
    let trimmed = replaced.trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        return None;
    }
    let stem = trimmed.split('.').next().unwrap_or("").trim_end_matches(' ');
    if WINDOWS_RESERVED.iter().any(|r| r.eq_ignore_ascii_case(stem)) {
        return Some(format!("_{trimmed}"));
    }
    Some(trimmed.to_string())
}

/// Builds a non-existing target path: `name`, then `stem_2.ext`, `stem_3.ext`, ...
pub(crate) fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let p = Path::new(name);
    let stem = p
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| name.to_string());
    let ext = p.extension().map(|e| e.to_string_lossy().into_owned());
    let mut n: u32 = 2;
    loop {
        let candidate = match &ext {
            Some(e) => dir.join(format!("{stem}_{n}.{e}")),
            None => dir.join(format!("{stem}_{n}")),
        };
        if !candidate.exists() {
            return candidate;
        }
        n += 1;
    }
}

/// Creates `dir` if needed and writes `bytes` under a sanitized, de-duplicated
/// name; returns the written path. The file is created with `create_new`, so an
/// existing file is never overwritten, not even if one appears in between.
pub fn save_bytes(dir: &Path, filename: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    use std::io::Write as _;
    std::fs::create_dir_all(dir).map_err(|e| format!("download directory unusable: {e}"))?;
    let name = sanitize_filename(filename)?;
    for _ in 0..1000 {
        let path = unique_path(dir, &name);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut f) => {
                f.write_all(bytes).map_err(|e| format!("file not writable: {e}"))?;
                return Ok(path);
            }
            // Lost a race against another writer: pick the next free name.
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("file not writable: {e}")),
        }
    }
    Err("no free file name found".to_string())
}

pub fn decode_body_b64(body: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD
        .decode(body)
        .map_err(|_| "invalid base64 body".to_string())
}

/// Name of the environment variable that holds the user's home directory:
/// `USERPROFILE` on Windows, `HOME` elsewhere.
#[cfg(windows)]
const HOME_VAR: &str = "USERPROFILE";
#[cfg(not(windows))]
const HOME_VAR: &str = "HOME";

/// `<home>/Downloads`, as agreed for phase 3b (not the XDG-resolved one).
pub fn downloads_dir() -> Result<PathBuf, String> {
    let home = std::env::var(HOME_VAR)
        .map_err(|_| format!("environment variable {HOME_VAR} is not set"))?;
    if home.trim().is_empty() {
        return Err(format!("environment variable {HOME_VAR} is empty"));
    }
    Ok(PathBuf::from(home).join("Downloads"))
}

/// Saves attachment bytes into the Downloads directory and returns the target
/// path as a message (existing files keep their data, the suffix changes).
/// The write is short enough that no spawn_blocking thread is spent on it.
#[tauri::command]
pub async fn save_to_downloads(filename: String, body_b64: String) -> Result<String, String> {
    let bytes = decode_body_b64(&body_b64)?;
    // Android: no HOME and no direct file access to the public folder; the Kotlin
    // plugin writes through MediaStore (which also avoids overwriting).
    #[cfg(target_os = "android")]
    {
        let _ = &bytes;
        let name = sanitize_filename(&filename)?;
        return tauri_plugin_livault_android::save_to_downloads(&name, &body_b64);
    }
    #[cfg(not(target_os = "android"))]
    let dir = downloads_dir()?;
    #[cfg(not(target_os = "android"))]
    {
        let path = save_bytes(&dir, &filename, &bytes)?;
        Ok(path.to_string_lossy().into_owned())
    }
}

/// "Save as": desktop shows the system's save dialog (suggesting the Downloads folder and the
/// attachment's name), so the user picks folder and file name, and confirms overwriting through
/// the dialog itself. Returns the chosen path, or `None` if the dialog was cancelled.
/// Android has no such dialog here and keeps saving into Downloads (MediaStore).
#[tauri::command]
pub async fn save_attachment_as(
    app: tauri::AppHandle,
    filename: String,
    body_b64: String,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    {
        let _ = &app;
        return save_to_downloads(filename, body_b64).await.map(Some);
    }
    #[cfg(not(target_os = "android"))]
    {
        use tauri_plugin_dialog::DialogExt;
        let bytes = decode_body_b64(&body_b64)?;
        let name = sanitize_filename(&filename)?;
        let start_dir = downloads_dir().ok().filter(|d| d.is_dir());
        // The dialog blocks until it is closed: keep it off the async worker threads.
        tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
            let mut dialog = app.dialog().file().set_file_name(&name);
            if let Some(dir) = start_dir {
                dialog = dialog.set_directory(dir);
            }
            let Some(chosen) = dialog.blocking_save_file() else {
                return Ok(None);
            };
            let path = chosen.into_path().map_err(|e| format!("invalid path: {e}"))?;
            // Not every platform's dialog asks before replacing a file (portal dialogs on Linux
            // do not), so ask here whenever the target exists.
            if path.exists() {
                use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogKind};
                let file = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                let overwrite = app
                    .dialog()
                    .message(format!("Die Datei \"{file}\" existiert bereits. Überschreiben?"))
                    .title("Datei überschreiben?")
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCancelCustom("Überschreiben".into(), "Abbrechen".into()))
                    .blocking_show();
                if !overwrite {
                    return Ok(None);
                }
            }
            std::fs::write(&path, &bytes).map_err(|e| format!("file not writable: {e}"))?;
            Ok(Some(path.to_string_lossy().into_owned()))
        })
        .await
        .map_err(|e| format!("dialog failed: {e}"))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_keeps_the_bare_name_and_rejects_dot_entries() {
        assert_eq!(sanitize_filename("report.pdf").unwrap(), "report.pdf");
        assert_eq!(sanitize_filename("a/b/report.pdf").unwrap(), "report.pdf");
        // Backslashes count as separators as well (Windows-style input).
        assert_eq!(sanitize_filename("a\\b\\c.txt").unwrap(), "c.txt");
        assert_eq!(sanitize_filename("a\\..\\b.txt").unwrap(), "b.txt");
        assert_eq!(sanitize_filename(".hidden").unwrap(), ".hidden");
        assert!(sanitize_filename("").is_err());
        assert!(sanitize_filename("/").is_err());
        assert!(sanitize_filename(".").is_err());
        assert!(sanitize_filename("..").is_err());
        assert!(sanitize_filename("a/..").is_err());
        assert!(sanitize_filename("bad\u{0}name").is_err());
    }

    #[test]
    fn windows_safe_name_blocks_streams_reserved_names_and_trailing_dots() {
        assert_eq!(windows_safe_name("report.pdf").unwrap(), "report.pdf");
        // Alternate data stream and other forbidden characters.
        assert_eq!(windows_safe_name("a.txt:evil").unwrap(), "a.txt_evil");
        assert_eq!(windows_safe_name("a<b>c|d?e*f\"g").unwrap(), "a_b_c_d_e_f_g");
        // Trailing dots and spaces are stripped by Windows and would alias names.
        assert_eq!(windows_safe_name("name. . ").unwrap(), "name");
        assert!(windows_safe_name("...").is_none());
        // Reserved device names, with and without extension, any case.
        assert_eq!(windows_safe_name("CON").unwrap(), "_CON");
        assert_eq!(windows_safe_name("nul.txt").unwrap(), "_nul.txt");
        assert_eq!(windows_safe_name("Com1.tar.gz").unwrap(), "_Com1.tar.gz");
        assert_eq!(windows_safe_name("console.txt").unwrap(), "console.txt");
    }

    #[test]
    fn save_bytes_never_overwrites_an_existing_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("keep.txt"), b"original").expect("seed");
        let path = save_bytes(dir.path(), "keep.txt", b"new").expect("save");
        assert_eq!(path, dir.path().join("keep_2.txt"));
        assert_eq!(std::fs::read(dir.path().join("keep.txt")).unwrap(), b"original");
    }

    #[test]
    fn save_bytes_deduplicates_with_numeric_suffixes() {
        let dir = tempfile::tempdir().expect("tempdir");

        let first = save_bytes(dir.path(), "doc.txt", b"first").expect("first write");
        assert_eq!(first, dir.path().join("doc.txt"));
        let second = save_bytes(dir.path(), "doc.txt", b"second").expect("second write");
        assert_eq!(second, dir.path().join("doc_2.txt"));
        let third = save_bytes(dir.path(), "doc.txt", b"third").expect("third write");
        assert_eq!(third, dir.path().join("doc_3.txt"));

        // Suffix lands on the stem, the extension stays in place.
        let gz = save_bytes(dir.path(), "log.tar.gz", b"x").expect("gz write");
        assert_eq!(gz, dir.path().join("log.tar.gz"));
        let gz2 = save_bytes(dir.path(), "log.tar.gz", b"y").expect("gz write 2");
        assert_eq!(gz2, dir.path().join("log.tar_2.gz"));

        assert_eq!(
            std::fs::read(&first).expect("read first"),
            b"first".to_vec()
        );
        assert_eq!(
            std::fs::read(&second).expect("read second"),
            b"second".to_vec()
        );
    }

    #[test]
    fn save_bytes_cannot_escape_the_target_directory() {
        let outside = tempfile::tempdir().expect("outside tempdir");
        let dir = tempfile::tempdir().expect("target tempdir");
        let outside_root = outside.path().join("evil.txt");

        let path = save_bytes(dir.path(), "../evil.txt", b"data").expect("save");
        assert_eq!(path, dir.path().join("evil.txt"));
        assert!(path.starts_with(dir.path()), "must stay inside: {path:?}");
        assert!(!outside_root.exists(), "target outside must not be written");
    }

    #[test]
    fn decode_body_b64_is_strict_and_empty_becomes_an_empty_file() {
        assert!(decode_body_b64("not-base64!").is_err());
        assert!(decode_body_b64("AP8=").is_ok());

        let dir = tempfile::tempdir().expect("tempdir");
        let path = save_bytes(dir.path(), "empty.bin", &decode_body_b64("").expect("decode"))
            .expect("save");
        assert!(path.exists());
        assert_eq!(std::fs::read(&path).expect("read").len(), 0);
    }
}
