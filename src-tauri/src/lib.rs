mod audio;
mod meta;
mod settings;

use audio::{CutRequest, CutResult, ProbeInfo, TrackEntry};
use meta::{TagEdit, TrackMeta};
use settings::Settings;
use std::path::PathBuf;
use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{Emitter, Manager};

/// Tauri runs plain `fn` commands on the main thread, which would freeze the window
/// while ffmpeg works. Everything slow goes through this helper instead.
async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn check_ffmpeg() -> Result<String, String> {
    blocking(audio::ffmpeg_version).await
}

#[tauri::command]
async fn list_audio(
    app: tauri::AppHandle,
    dir: String,
    recursive: bool,
) -> Result<Vec<TrackEntry>, String> {
    let path = PathBuf::from(&dir);
    // Let the webview stream files from the chosen folder (and only that folder) to the player.
    app.asset_protocol_scope()
        .allow_directory(&path, true)
        .map_err(|e| e.to_string())?;
    blocking(move || audio::list_audio(&path, recursive)).await
}

#[tauri::command]
async fn probe_audio(path: String) -> Result<ProbeInfo, String> {
    blocking(move || audio::probe(&PathBuf::from(path))).await
}

#[tauri::command]
async fn cut_audio(request: CutRequest) -> Result<CutResult, String> {
    blocking(move || audio::cut(&request)).await
}

/// Tags, duration and a small cover thumbnail for a batch of files.
/// The page asks for batches so the list can appear first and fill in as this completes.
#[tauri::command]
async fn read_meta(paths: Vec<String>) -> Result<Vec<TrackMeta>, String> {
    blocking(move || Ok(meta::read_many(&paths, true))).await
}

#[tauri::command]
async fn write_tags(edit: TagEdit) -> Result<TrackMeta, String> {
    blocking(move || meta::write_tags(&edit)).await
}

/// Small preview of a picture file chosen as a new cover.
#[tauri::command]
async fn preview_cover(path: String) -> Result<String, String> {
    blocking(move || meta::cover_preview(&PathBuf::from(path))).await
}

/// Moves a song to the Recycle Bin.
#[tauri::command]
async fn delete_file(path: String) -> Result<(), String> {
    blocking(move || meta::delete_to_trash(&PathBuf::from(path))).await
}

/// Name of the folder that holds settings.json, inside the user's config folder.
const CONFIG_FOLDER: &str = "Music Trimmer Config";

fn settings_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    // Windows: %APPDATA%\\Music Trimmer Config\\settings.json
    // (Tauri's own app_config_dir() is named after "identifier", which cannot contain spaces, so the folder is built by hand.)
    let base = app.path().config_dir().map_err(|e| e.to_string())?;
    let file = base.join(CONFIG_FOLDER).join("settings.json");
    if !file.exists() {
        // Earlier versions used other folder names: bring the settings along.
        for old_name in ["music-trimmer", "com.musictrimmer.app"] {
            let old = base.join(old_name).join("settings.json");
            if old.is_file() {
                if let Some(dir) = file.parent() {
                    let _ = std::fs::create_dir_all(dir);
                }
                if std::fs::copy(&old, &file).is_ok() {
                    break;
                }
            }
        }
    }
    Ok(file)
}

#[tauri::command]
async fn get_settings(app: tauri::AppHandle) -> Result<Settings, String> {
    let file = settings_file(&app)?;
    blocking(move || Ok(settings::load(&file))).await
}

#[tauri::command]
async fn save_settings(app: tauri::AppHandle, settings: Settings) -> Result<(), String> {
    let file = settings_file(&app)?;
    blocking(move || settings::save(&file, &settings)).await
}

/// Where settings.json lives (shown in the menu).
#[tauri::command]
fn settings_path(app: tauri::AppHandle) -> Result<String, String> {
    settings_file(&app).map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn reveal_in_folder(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // explorer returns a non-zero exit code even when it works, so only spawn.
        std::process::Command::new("explorer")
            .raw_arg(format!("/select,\"{}\"", path))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-R", &path])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let parent = std::path::Path::new(&path)
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_default();
        std::process::Command::new("xdg-open")
            .arg(parent)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The standard Windows menu bar, with one menu: File.
/// A tab in the text (for example "\tCtrl+O") shows the key on the right, like any Windows menu;
/// the page itself handles the keys.
fn build_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let item = |id: &str, text: &str| MenuItemBuilder::with_id(id, text).build(app);
    let file = SubmenuBuilder::new(app, "&File")
        .item(&item("open_folder", "&Open folder\u{2026}\tCtrl+O")?)
        .item(&item("change_source", "&Quick change\u{2026}\tCtrl+Shift+O")?)
        .item(&item("reload_folder", "&Reload source folder\tF5")?)
        .separator()
        .item(&item("devtools", "Open &developer tools\tF12")?)
        .item(&item("shortcuts", "&Keyboard shortcuts\tF1")?)
        .item(&item("settings_file", "Show &settings file")?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, Some("E&xit"))?)
        .build()?;
    MenuBuilder::new(app).item(&file).build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            app.set_menu(build_menu(app.handle())?)?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            let id = event.id().as_ref().to_string();
            if id == "devtools" {
                if let Some(w) = app.get_webview_window("main") {
                    w.open_devtools();
                }
            } else {
                // everything else is done by the page
                let _ = app.emit("menu", id);
            }
        })
        .invoke_handler(tauri::generate_handler![
            check_ffmpeg,
            list_audio,
            probe_audio,
            cut_audio,
            read_meta,
            write_tags,
            preview_cover,
            delete_file,
            get_settings,
            save_settings,
            settings_path,
            reveal_in_folder
        ])
        .run(tauri::generate_context!())
        .expect("error while running Music Trimmer");
}
