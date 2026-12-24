mod audio;

use audio::{CutRequest, CutResult, ProbeInfo, TrackEntry};
use std::path::PathBuf;
use tauri::Manager;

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            check_ffmpeg,
            list_audio,
            probe_audio,
            cut_audio,
            reveal_in_folder
        ])
        .run(tauri::generate_context!())
        .expect("error while running Music Trimmer");
}
