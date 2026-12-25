// Prevents an additional console window on Windows in release builds, DO NOT REMOVE.
// Windows packaging arrives in phase 3c on this structure.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    app_lib::run()
}
