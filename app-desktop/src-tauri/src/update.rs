// App update via the Tauri updater plugin (Phase 5). The manifest (latest.json
// per Tauri updater spec) is served from the LiVault homepage; the URL and the
// public signature key are in tauri.conf.json. The signature check happens
// inside the plugin.
//
// Desktop: the updater plugin downloads, verifies and installs. Android cannot
// install an APK on its own, so there `update_check` only reads the same manifest,
// compares the version and hands out the APK download link; `update_open_download`
// opens that link in the system browser. The commands exist on every platform
// (stubs where unsupported) so the registration in lib.rs stays free of conditions.
use serde::Serialize;

#[derive(Serialize)]
pub struct UpdateState {
    pub available: bool,
    pub current_version: String,
    pub new_version: Option<String>,
    pub notes: Option<String>,
    /// Android only: link to the APK of the new version.
    pub download_url: Option<String>,
}

/// Every download link must stay inside this folder of the LiVault homepage.
const DOWNLOAD_BASE: &str = "https://www.mertinkat.de/downloads/livault/";

/// Compares "1.2.3" style versions numerically; `None` if one side is not numeric.
#[allow(dead_code)]
fn is_newer(candidate: &str, current: &str) -> Option<bool> {
    fn parts(v: &str) -> Option<Vec<u64>> {
        v.trim().trim_start_matches('v').split('.').map(|p| p.parse().ok()).collect()
    }
    let (a, b) = (parts(candidate)?, parts(current)?);
    let n = a.len().max(b.len());
    for i in 0..n {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return Some(x > y);
        }
    }
    Some(false)
}

/// APK link for a version; the manifest itself only lists desktop files.
#[allow(dead_code)]
fn apk_url(version: &str) -> String {
    format!("{DOWNLOAD_BASE}livault-android-{version}.apk")
}

/// Reads version and notes from the Tauri updater manifest and compares them
/// with the installed version.
#[allow(dead_code)]
fn state_from_manifest(manifest: &str, current: &str) -> Result<UpdateState, String> {
    let json: serde_json::Value =
        serde_json::from_str(manifest).map_err(|e| format!("update manifest unreadable: {e}"))?;
    let version = json
        .get("version")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "update manifest has no version".to_string())?
        .trim_start_matches('v')
        .to_string();
    let newer = is_newer(&version, current)
        .ok_or_else(|| format!("update manifest version not numeric: {version}"))?;
    let notes = json.get("notes").and_then(|v| v.as_str()).map(str::to_string);
    Ok(if newer {
        UpdateState {
            available: true,
            current_version: current.to_string(),
            download_url: Some(apk_url(&version)),
            new_version: Some(version),
            notes,
        }
    } else {
        UpdateState {
            available: false,
            current_version: current.to_string(),
            new_version: None,
            notes: None,
            download_url: None,
        }
    })
}

/// Name of an AppImage after an update: "LiVault_0.2.5_amd64.AppImage" with the new
/// version "0.2.6" becomes "LiVault_0.2.6_amd64.AppImage". Only names that follow the
/// release naming are changed; anything else (a name the user chose) stays `None`.
#[allow(dead_code)]
fn renamed_appimage(file_name: &str, new_version: &str) -> Option<String> {
    let is_version = |v: &str| !v.is_empty() && v.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    if !is_version(new_version) {
        return None;
    }
    let rest = file_name.strip_prefix("LiVault_")?;
    let (old_version, tail) = rest.split_once('_')?;
    if !is_version(old_version) || old_version == new_version || !tail.ends_with(".AppImage") {
        return None;
    }
    Some(format!("LiVault_{new_version}_{tail}"))
}

/// Renames the freshly updated AppImage in place to carry the new version. Never
/// overwrites an existing file; returns the new file name when it renamed.
#[allow(dead_code)]
fn rename_updated_appimage(path: &std::path::Path, new_version: &str) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let new_name = renamed_appimage(name, new_version)?;
    let target = path.with_file_name(&new_name);
    if target.exists() || !path.is_file() {
        return None;
    }
    std::fs::rename(path, &target).ok()?;
    Some(new_name)
}

/// Only https links inside the LiVault download folder may be opened.
#[allow(dead_code)]
fn is_allowed_download_url(url: &str) -> bool {
    url.starts_with(DOWNLOAD_BASE)
        && url.len() > DOWNLOAD_BASE.len()
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
        && !url[DOWNLOAD_BASE.len()..].contains(['?', '#', '\\'])
        && !url[DOWNLOAD_BASE.len()..].contains("..")
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop {
    use super::UpdateState;
    use tauri::AppHandle;
    use tauri_plugin_updater::UpdaterExt;

    pub async fn check(app: AppHandle) -> Result<UpdateState, String> {
        let updater = app.updater().map_err(|e| format!("updater unavailable: {e}"))?;
        let current = app.package_info().version.to_string();
        let update = updater
            .check()
            .await
            .map_err(|e| format!("update check failed: {e}"))?;
        Ok(match update {
            Some(u) => UpdateState {
                available: true,
                current_version: current,
                new_version: Some(u.version.clone()),
                notes: u.body.clone(),
                download_url: None,
            },
            None => UpdateState {
                available: false,
                current_version: current,
                new_version: None,
                notes: None,
                download_url: None,
            },
        })
    }

    /// Installs the update. On a Linux AppImage the updated file is renamed to the
    /// new version afterwards; the new file name is returned in that case.
    pub async fn install(app: AppHandle) -> Result<Option<String>, String> {
        let updater = app.updater().map_err(|e| format!("updater unavailable: {e}"))?;
        let update = updater
            .check()
            .await
            .map_err(|e| format!("update check failed: {e}"))?
            .ok_or_else(|| "no update available".to_string())?;
        let new_version = update.version.clone();
        update
            .download_and_install(|_chunk, _total| {}, || {})
            .await
            .map_err(|e| format!("update download/install failed: {e}"))?;
        // $APPIMAGE is the path of the running AppImage (set by the AppImage runtime).
        Ok(std::env::var_os("APPIMAGE")
            .and_then(|p| super::rename_updated_appimage(std::path::Path::new(&p), &new_version)))
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
pub async fn update_check(app: tauri::AppHandle) -> Result<UpdateState, String> {
    desktop::check(app).await
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
pub async fn update_install(app: tauri::AppHandle) -> Result<Option<String>, String> {
    desktop::install(app).await
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
pub async fn update_open_download(_url: String) -> Result<(), String> {
    Err("the download link is only used on Android".to_string())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn update_check(app: tauri::AppHandle) -> Result<UpdateState, String> {
    let current = app.package_info().version.to_string();
    let endpoint = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("endpoints"))
        .and_then(|e| e.get(0))
        .and_then(|e| e.as_str())
        .map(str::to_string)
        .ok_or_else(|| "no update endpoint configured".to_string())?;
    if !endpoint.starts_with(DOWNLOAD_BASE) {
        return Err("update endpoint outside the LiVault download folder".to_string());
    }
    // The platform HTTP stack does the TLS part (reqwest/rustls has no certificate
    // verifier on Android without extra JNI setup and panics there).
    let body = tauri::async_runtime::spawn_blocking(move || {
        tauri_plugin_livault_android::fetch_text(&endpoint)
    })
    .await
    .map_err(|e| format!("update check failed: {e}"))??;
    state_from_manifest(&body, &current)
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn update_open_download(url: String) -> Result<(), String> {
    if !is_allowed_download_url(&url) {
        return Err("link not allowed".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || tauri_plugin_livault_android::open_url(&url))
        .await
        .map_err(|e| format!("opening the link failed: {e}"))?
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn update_check() -> Result<UpdateState, String> {
    Err("updates are not available on this platform".to_string())
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn update_open_download(_url: String) -> Result<(), String> {
    Err("updates are not available on this platform".to_string())
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[tauri::command]
pub async fn update_install() -> Result<Option<String>, String> {
    Err("updates are not available on this platform".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_compare_is_numeric() {
        assert_eq!(is_newer("0.2.10", "0.2.9"), Some(true));
        assert_eq!(is_newer("0.2.5", "0.2.5"), Some(false));
        assert_eq!(is_newer("0.2.4", "0.2.5"), Some(false));
        assert_eq!(is_newer("0.3", "0.2.9"), Some(true));
        assert_eq!(is_newer("abc", "0.2.5"), None);
    }

    #[test]
    fn manifest_newer_gives_apk_link() {
        let m = r#"{"version":"0.2.5","notes":"Neu","platforms":{}}"#;
        let s = state_from_manifest(m, "0.2.4").unwrap();
        assert!(s.available);
        assert_eq!(s.new_version.as_deref(), Some("0.2.5"));
        assert_eq!(
            s.download_url.as_deref(),
            Some("https://www.mertinkat.de/downloads/livault/livault-android-0.2.5.apk")
        );
        assert!(is_allowed_download_url(s.download_url.as_deref().unwrap()));
    }

    #[test]
    fn manifest_same_or_older_means_no_update() {
        let m = r#"{"version":"0.2.5"}"#;
        assert!(!state_from_manifest(m, "0.2.5").unwrap().available);
        assert!(!state_from_manifest(m, "0.2.6").unwrap().available);
        assert!(state_from_manifest("{}", "0.2.5").is_err());
        assert!(state_from_manifest("kein json", "0.2.5").is_err());
    }

    #[test]
    fn appimage_name_follows_the_new_version() {
        assert_eq!(
            renamed_appimage("LiVault_0.2.5_amd64.AppImage", "0.2.6").as_deref(),
            Some("LiVault_0.2.6_amd64.AppImage")
        );
        assert_eq!(renamed_appimage("LiVault_0.2.5_amd64.AppImage", "0.2.5"), None);
        assert_eq!(renamed_appimage("livault.AppImage", "0.2.6"), None);
        assert_eq!(renamed_appimage("LiVault_test_amd64.AppImage", "0.2.6"), None);
        assert_eq!(renamed_appimage("LiVault_0.2.5_amd64.deb", "0.2.6"), None);
        assert_eq!(renamed_appimage("LiVault_0.2.5_amd64.AppImage", "../x"), None);
        assert_eq!(renamed_appimage("LiVault_0.2.5_amd64.AppImage", ""), None);
    }

    #[test]
    fn appimage_is_renamed_but_never_overwrites() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("LiVault_0.2.5_amd64.AppImage");
        std::fs::write(&old, b"neu").unwrap();
        let name = rename_updated_appimage(&old, "0.2.6");
        assert_eq!(name.as_deref(), Some("LiVault_0.2.6_amd64.AppImage"));
        assert!(!old.exists());
        assert_eq!(std::fs::read(dir.path().join("LiVault_0.2.6_amd64.AppImage")).unwrap(), b"neu");

        // Target already there: nothing is touched.
        let other = dir.path().join("LiVault_0.2.6_amd64.AppImage");
        let again = dir.path().join("LiVault_0.2.4_amd64.AppImage");
        std::fs::write(&again, b"alt").unwrap();
        assert_eq!(rename_updated_appimage(&again, "0.2.6"), None);
        assert!(again.exists());
        assert_eq!(std::fs::read(other).unwrap(), b"neu");
    }

    #[test]
    fn only_homepage_download_links_are_allowed() {
        let ok = "https://www.mertinkat.de/downloads/livault/livault-android-0.2.5.apk";
        assert!(is_allowed_download_url(ok));
        assert!(!is_allowed_download_url("http://www.mertinkat.de/downloads/livault/a.apk"));
        assert!(!is_allowed_download_url("https://evil.example/downloads/livault/a.apk"));
        assert!(!is_allowed_download_url("https://www.mertinkat.de/downloads/livault/"));
        assert!(!is_allowed_download_url("https://www.mertinkat.de/downloads/livault/../x.apk"));
        assert!(!is_allowed_download_url("https://www.mertinkat.de/downloads/livault/a.apk?x=1"));
        assert!(!is_allowed_download_url("https://www.mertinkat.de/downloads/livault/a b.apk"));
        assert!(!is_allowed_download_url("https://www.mertinkat.de/downloads/livault.evil/a.apk"));
    }
}
