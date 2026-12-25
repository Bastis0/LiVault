// Unlocking with the fingerprint. Only Android has it; everywhere else it is unavailable.
// Android keeps the app password behind a strong biometric check (see LiVaultPlugin.kt).

#[cfg(target_os = "android")]
use tauri_plugin_livault_android as android;

/// What the settings and the lock screen offer.
pub fn status() -> String {
    #[cfg(target_os = "android")]
    return android::biometric_status().unwrap_or_else(|_| "unavailable".to_string());
    #[cfg(not(target_os = "android"))]
    "unavailable".to_string()
}

/// Forgets the stored password.
pub fn clear() -> Result<(), String> {
    #[cfg(target_os = "android")]
    return android::biometric_clear();
    #[cfg(not(target_os = "android"))]
    Ok(())
}

/// Asks for a finger and stores the password behind it.
pub fn store(password: &str) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return android::biometric_store(password);
    #[cfg(not(target_os = "android"))]
    {
        let _ = password;
        Err("no fingerprint on this platform".to_string())
    }
}

/// Asks for a finger and returns the password.
pub fn load() -> Result<String, String> {
    #[cfg(target_os = "android")]
    return android::biometric_load();
    #[cfg(not(target_os = "android"))]
    Err("no fingerprint on this platform".to_string())
}

/// Hides the content in the overview of recent apps (Android only).
pub fn set_privacy(enabled: bool) {
    #[cfg(target_os = "android")]
    if let Err(e) = android::set_privacy(enabled) {
        log::warn!("the app overview could not be changed: {e}");
    }
    #[cfg(not(target_os = "android"))]
    let _ = enabled;
}
