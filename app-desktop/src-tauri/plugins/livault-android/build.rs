// No JS-callable commands: the Rust side of the app calls the plugin directly,
// so no permission entries are needed.
const COMMANDS: &[&str] = &[];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
