// Desktop shell entry point. Commands (SQL store, secret store, HTTP client)
// for the phase-3b TS bridge are registered below.
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // Desktop: native "save as" dialog for attachments.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_dialog::init());
    // App update via signed manifests (Phase 5), desktop platforms only.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    // Android: Keystore-backed secret storage (the keyring crate has no Android store).
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_livault_android::init());
    builder
        .manage(store::SharedStoreState::default())
        .setup(|app| {
            lock::init(&app.path().app_data_dir()?);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            store::sqlite_exec,
            store::sqlite_query,
            store::sqlite_savepoint_begin,
            store::sqlite_savepoint_rollback,
            store::sqlite_savepoint_release,
            store::sqlite_commit,
            store::sqlite_rollback,
            store::vault_close,
            secrets::secret_get,
            secrets::secret_set,
            secrets::secret_delete,
            http_client::http_request,
            fs::save_to_downloads,
            fs::save_attachment_as,
            backup::backup_info,
            backup::backup_pick_save_target,
            backup::backup_pick_source,
            backup::backup_export,
            backup::backup_restore,
            offsite::commands::offsite_state,
            offsite::commands::offsite_save_passphrase,
            offsite::commands::offsite_save_device_name,
            offsite::commands::offsite_save_target,
            offsite::commands::offsite_test,
            offsite::commands::offsite_run,
            offsite::commands::offsite_list,
            offsite::commands::offsite_fetch,
            offsite::commands::offsite_discard,
            lock::commands::lock_state,
            lock::commands::lock_enable,
            lock::commands::lock_disable,
            lock::commands::lock_unlock,
            lock::commands::lock_change,
            lock::commands::lock_reset,
            lock::commands::lock_biometric_enable,
            lock::commands::lock_biometric_disable,
            lock::commands::lock_unlock_biometric,
            update::update_check,
            update::update_install,
            update::update_open_download
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

pub mod backup;
mod db;
mod fs;
mod update;
mod http_client;
mod lock;
mod offsite;
mod secrets;
mod store;
