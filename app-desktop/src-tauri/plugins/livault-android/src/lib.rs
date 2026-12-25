// Android helpers for LiVault: Keystore backed secret storage and saving to Downloads.
//
// The `keyring` crate has no Android store (it silently keeps secrets in memory,
// so the database key would change on every start). This plugin hands the three
// secret operations to Kotlin (`LiVaultPlugin`), which encrypts every value with
// an AES-256-GCM key that never leaves the Android Keystore. It also serves the
// backup file routes: saving to Downloads (MediaStore) and the SAF document
// export (system create-file picker) / restore import (system file picker).
//
// On every other platform the plugin does nothing and the functions return an
// error, the desktop builds use the `keyring` crate instead.

#[cfg(target_os = "android")]
mod android {
    use serde::{Deserialize, Serialize};
    use std::sync::OnceLock;
    use tauri::plugin::PluginHandle;

    static HANDLE: OnceLock<PluginHandle<tauri::Wry>> = OnceLock::new();

    pub fn register(handle: PluginHandle<tauri::Wry>) {
        let _ = HANDLE.set(handle);
    }

    #[derive(Serialize)]
    struct KeyArgs<'a> {
        key: &'a str,
    }

    #[derive(Serialize)]
    struct SetArgs<'a> {
        key: &'a str,
        value: &'a str,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SaveArgs<'a> {
        filename: &'a str,
        body_b64: &'a str,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ExportDocArgs<'a> {
        display_name: &'a str,
        source_path: &'a str,
    }

    #[derive(Serialize)]
    struct UrlArgs<'a> {
        url: &'a str,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct HttpArgs<'a> {
        method: &'a str,
        url: &'a str,
        headers_json: String,
        body_b64: Option<&'a str>,
        timeout_ms: u64,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct HttpResp {
        status: u16,
        headers_json: String,
        body_b64: String,
    }

    #[derive(Deserialize)]
    struct BodyResp {
        body: String,
    }

    #[derive(Deserialize)]
    struct PathResp {
        path: String,
    }

    #[derive(Deserialize)]
    struct ValueResp {
        value: Option<String>,
    }

    #[derive(Deserialize)]
    struct UriResp {
        uri: String,
    }

    #[derive(Serialize)]
    struct ValueArgs<'a> {
        value: &'a str,
    }

    #[derive(Serialize)]
    struct EnabledArgs {
        enabled: bool,
    }

    /// `unavailable`, `none_enrolled`, `off` or `on` (a password is stored).
    pub fn biometric_status() -> Result<String, String> {
        let resp: ValueResp = handle()?
            .run_mobile_plugin("biometricStatus", ())
            .map_err(|e| e.to_string())?;
        resp.value.ok_or_else(|| "no biometric status".to_string())
    }

    /// Asks for a finger and stores the value behind it. Blocks until the prompt is closed.
    /// Known errors contain `biometric:cancelled`, `:invalidated` or `:lockout`.
    pub fn biometric_store(value: &str) -> Result<(), String> {
        handle()?
            .run_mobile_plugin::<serde_json::Value>("biometricStore", ValueArgs { value })
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    /// Asks for a finger and returns the stored value; errors like `biometric_store`.
    pub fn biometric_load() -> Result<String, String> {
        let resp: ValueResp = handle()?
            .run_mobile_plugin("biometricLoad", ())
            .map_err(|e| e.to_string())?;
        resp.value.ok_or_else(|| "biometric:invalidated".to_string())
    }

    pub fn biometric_clear() -> Result<(), String> {
        handle()?
            .run_mobile_plugin::<serde_json::Value>("biometricClear", ())
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    /// Hides the content of the app in the overview of recent apps.
    pub fn set_privacy(enabled: bool) -> Result<(), String> {
        handle()?
            .run_mobile_plugin::<serde_json::Value>("setPrivacy", EnabledArgs { enabled })
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    fn handle() -> Result<&'static PluginHandle<tauri::Wry>, String> {
        HANDLE
            .get()
            .ok_or_else(|| "android secret plugin not initialised".to_string())
    }

    // Error texts never contain the secret value, only the key name.
    pub fn get(key: &str) -> Result<Option<String>, String> {
        let resp: ValueResp = handle()?
            .run_mobile_plugin("secretGet", KeyArgs { key })
            .map_err(|e| format!("android keystore read failed ({key}): {e}"))?;
        Ok(resp.value)
    }

    pub fn set(key: &str, value: &str) -> Result<(), String> {
        handle()?
            .run_mobile_plugin::<serde_json::Value>("secretSet", SetArgs { key, value })
            .map(|_| ())
            .map_err(|e| format!("android keystore write failed ({key}): {e}"))
    }

    /// Saves the (already validated) base64 body into the public Downloads folder and
    /// returns the display path. `filename` must be a bare, sanitised name.
    pub fn save_to_downloads(filename: &str, body_b64: &str) -> Result<String, String> {
        let resp: PathResp = handle()?
            .run_mobile_plugin("saveToDownloads", SaveArgs { filename, body_b64 })
            .map_err(|e| format!("saving to downloads failed: {e}"))?;
        Ok(resp.path)
    }

    pub fn delete(key: &str) -> Result<(), String> {
        handle()?
            .run_mobile_plugin::<serde_json::Value>("secretDelete", KeyArgs { key })
            .map(|_| ())
            .map_err(|e| format!("android keystore delete failed ({key}): {e}"))
    }

    /// Asks the user (system "create document" picker, no storage permission)
    /// to create a new document with the given suggested name and copies the
    /// already written source file buffered into it. Returns the document Uri
    /// (a plain display value for the UI; the copy is already done — SAF Uris
    /// cannot be handed out as paths). Blocking call: run it off the async
    /// workers, exactly like the desktop file dialogs.
    pub fn export_document(display_name: &str, source_path: &str) -> Result<String, String> {
        let resp: UriResp = handle()?
            .run_mobile_plugin(
                "exportDocument",
                ExportDocArgs {
                    display_name,
                    source_path,
                },
            )
            .map_err(|e| format!("document export failed: {e}"))?;
        Ok(resp.uri)
    }

    /// One https request through the platform HTTP stack. Returns status, header
    /// pairs (names lower-cased) and the base64 body. The error text holds only
    /// the Java exception class (`httpRequest failed: SocketTimeoutException`).
    pub fn http_request(
        method: &str,
        url: &str,
        headers: &[(String, String)],
        body_b64: Option<&str>,
        timeout_ms: u64,
    ) -> Result<(u16, Vec<(String, String)>, String), String> {
        let headers_json = serde_json::to_string(headers).map_err(|e| e.to_string())?;
        let resp: HttpResp = handle()?
            .run_mobile_plugin(
                "httpRequest",
                HttpArgs {
                    method,
                    url,
                    headers_json,
                    body_b64,
                    timeout_ms,
                },
            )
            .map_err(|e| e.to_string())?;
        let pairs: Vec<(String, String)> =
            serde_json::from_str(&resp.headers_json).map_err(|e| e.to_string())?;
        Ok((resp.status, pairs, resp.body_b64))
    }

    /// Reads a small text document over https through the platform HTTP stack
    /// (the update manifest). Blocking call.
    pub fn fetch_text(url: &str) -> Result<String, String> {
        let resp: BodyResp = handle()?
            .run_mobile_plugin("fetchText", UrlArgs { url })
            .map_err(|e| format!("fetching {url} failed: {e}"))?;
        Ok(resp.body)
    }

    /// Opens an https link in the system browser (APK download link).
    pub fn open_url(url: &str) -> Result<(), String> {
        handle()?
            .run_mobile_plugin::<serde_json::Value>("openUrl", UrlArgs { url })
            .map(|_| ())
            .map_err(|e| format!("opening the link failed: {e}"))
    }

    /// Asks the user (system "open document" picker) for the file to restore
    /// from and copies it into the app cache directory. Returns the local path
    /// of the copy (a SAF Uri is not readable from Rust, so the picker result
    /// is materialised as a plain file). Blocking call.
    pub fn open_document() -> Result<String, String> {
        let resp: PathResp = handle()?
            .run_mobile_plugin("openDocument", ())
            .map_err(|e| format!("document open failed: {e}"))?;
        Ok(resp.path)
    }
}

#[cfg(target_os = "android")]
pub use android::{
    biometric_clear, biometric_load, biometric_status, biometric_store, set_privacy,
    delete as secret_delete, export_document, fetch_text, get as secret_get, http_request,
    open_document, open_url,
    save_to_downloads, set as secret_set,
};

/// Registers the Kotlin plugin (Android) or does nothing (other platforms).
pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("livault-android")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin(
                    "de.mertinkat.livault.plugin",
                    "LiVaultPlugin",
                )?;
                android::register(handle);
            }
            Ok(())
        })
        .build()
}
