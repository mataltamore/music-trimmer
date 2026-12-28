//! settings.json: remembers the music folder and the user's choices between runs.
//! Lives in the "Music Trimmer Config" folder, which on Windows is %APPDATA%\Music Trimmer Config\.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

pub const MAX_RECENT: usize = 8;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// The folder shown at start-up.
    pub source_folder: Option<String>,
    /// Folders used before, newest first (the "Change source" list).
    pub recent_folders: Vec<String>,
    pub include_subfolders: bool,
    /// "name", "title", "artist", "album", "duration", "track", "ext" or "size".
    pub sort_key: String,
    /// 1 = ascending, -1 = descending.
    pub sort_dir: i32,
    pub fade_in: f64,
    pub fade_out: f64,
    pub curve: String,
    /// Columns the user collapsed (time, track and size start collapsed): "title", "artist", "album", "duration", "track", "ext", "size".
    pub collapsed_columns: Vec<String>,
    /// Where the song panel sits: "right" or "bottom".
    pub panel_dock: String,
    /// Whether the "Start and end" and "Fades" sections of the panel are open.
    pub controls_open: bool,
    /// Size of the song panel in pixels: its width at the right, its height at the bottom (0 = automatic).
    pub panel_width: u32,
    pub panel_height: u32,
    pub fades_open: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            source_folder: None,
            recent_folders: Vec::new(),
            include_subfolders: false,
            sort_key: "name".into(),
            sort_dir: 1,
            fade_in: 0.0,
            fade_out: 2.0,
            curve: "qsin".into(),
            collapsed_columns: vec!["duration".into(), "track".into(), "size".into()],
            panel_dock: "right".into(),
            controls_open: false,
            panel_width: 420,
            panel_height: 0,
            fades_open: false,
        }
    }
}

impl Settings {
    /// Clamp anything a hand-edited file might have gotten wrong.
    pub fn sanitized(mut self) -> Settings {
        const KEYS: [&str; 8] = ["name", "title", "artist", "album", "duration", "track", "ext", "size"];
        if !KEYS.contains(&self.sort_key.as_str()) {
            self.sort_key = "name".into();
        }
        self.sort_dir = if self.sort_dir < 0 { -1 } else { 1 };
        if !matches!(self.curve.as_str(), "qsin" | "tri" | "hsin") {
            self.curve = "qsin".into();
        }
        const COLS: [&str; 7] = ["title", "artist", "album", "duration", "track", "ext", "size"];
        let mut cols: Vec<String> = Vec::new();
        for c in self.collapsed_columns.drain(..) {
            if COLS.contains(&c.as_str()) && !cols.contains(&c) {
                cols.push(c);
            }
        }
        self.collapsed_columns = cols;
        self.panel_width = self.panel_width.clamp(280, 1400);
        if self.panel_height != 0 {
            self.panel_height = self.panel_height.clamp(160, 2000);
        }
        if !matches!(self.panel_dock.as_str(), "right" | "bottom") {
            self.panel_dock = "right".into();
        }
        let ok = |v: f64| v.is_finite() && (0.0..=600.0).contains(&v);
        if !ok(self.fade_in) {
            self.fade_in = 0.0;
        }
        if !ok(self.fade_out) {
            self.fade_out = 2.0;
        }
        let mut seen: Vec<String> = Vec::new();
        for f in self.recent_folders.drain(..) {
            if !f.trim().is_empty() && !seen.contains(&f) {
                seen.push(f);
            }
        }
        seen.truncate(MAX_RECENT);
        self.recent_folders = seen;
        if matches!(&self.source_folder, Some(s) if s.trim().is_empty()) {
            self.source_folder = None;
        }
        self
    }
}

/// Reads the file. A missing file gives defaults. A damaged file is kept as settings.json.bak
/// (so nothing is lost) and defaults are used.
pub fn load(path: &Path) -> Settings {
    let Ok(text) = fs::read_to_string(path) else {
        return Settings::default();
    };
    match serde_json::from_str::<Settings>(&text) {
        Ok(s) => s.sanitized(),
        Err(_) => {
            let _ = fs::rename(path, path.with_extension("json.bak"));
            Settings::default()
        }
    }
}

/// Writes to a temporary file first and then renames it, so a crash cannot leave half a file.
pub fn save(path: &Path, settings: &Settings) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("Could not create the settings folder: {e}"))?;
    }
    let json = serde_json::to_string_pretty(&settings.clone().sanitized()).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| format!("Could not save settings: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("Could not save settings: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("music-trimmer-settings-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn missing_file_gives_defaults() {
        let d = dir("missing");
        assert_eq!(load(&d.join("settings.json")), Settings::default());
    }

    #[test]
    fn round_trip_creates_folder_and_keeps_values() {
        let d = dir("rt");
        let p = d.join("nested").join("settings.json");
        let s = Settings {
            source_folder: Some("C:\\Music".into()),
            recent_folders: vec!["C:\\Music".into(), "D:\\More".into()],
            include_subfolders: true,
            sort_key: "artist".into(),
            sort_dir: -1,
            fade_in: 0.5,
            fade_out: 4.0,
            curve: "hsin".into(),
            collapsed_columns: vec!["album".into()],
            panel_dock: "bottom".into(),
            controls_open: true,
            panel_width: 500,
            panel_height: 300,
            fades_open: false,
        };
        save(&p, &s).unwrap();
        assert_eq!(load(&p), s);
        assert!(!p.with_extension("json.tmp").exists());
    }

    #[test]
    fn damaged_file_is_kept_as_backup() {
        let d = dir("bad");
        let p = d.join("settings.json");
        fs::write(&p, "{ not json").unwrap();
        assert_eq!(load(&p), Settings::default());
        assert!(d.join("settings.json.bak").exists());
    }

    #[test]
    fn partial_and_hand_edited_files_are_repaired() {
        let d = dir("partial");
        let p = d.join("settings.json");
        fs::write(&p, r#"{"sourceFolder":"E:\\Songs","sortKey":"nonsense","fadeOut":-5,"curve":"zig","recentFolders":["a","a","b",""]}"#).unwrap();
        let s = load(&p);
        assert_eq!(s.source_folder.as_deref(), Some("E:\\Songs"));
        assert_eq!(s.sort_key, "name");
        assert_eq!(s.fade_out, 2.0);
        assert_eq!(s.curve, "qsin");
        assert_eq!(s.recent_folders, vec!["a", "b"]);
    }

    #[test]
    fn recent_list_is_capped() {
        let s = Settings {
            recent_folders: (0..20).map(|i| format!("f{i}")).collect(),
            ..Default::default()
        }
        .sanitized();
        assert_eq!(s.recent_folders.len(), MAX_RECENT);
    }
}
