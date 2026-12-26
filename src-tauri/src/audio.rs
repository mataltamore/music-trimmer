//! Everything that talks to ffmpeg / ffprobe.
//!
//! No Tauri types in here on purpose, so this module can be unit-tested on its own.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

pub const AUDIO_EXTS: &[&str] = &[
    "mp3", "opus", "ogg", "oga", "m4a", "aac", "flac", "wav", "wma", "aiff", "aif", "mka",
];

/// Containers where ffmpeg writes a cover as an "attached picture" stream.
const COVER_STREAM_EXTS: &[&str] = &["mp3", "m4a", "flac"];
/// Ogg containers keep the cover inside a METADATA_BLOCK_PICTURE tag instead.
/// (ffmpeg's Ogg muxer refuses a picture stream in several versions, so we build the tag ourselves.)
const COVER_VORBIS_EXTS: &[&str] = &["opus", "ogg", "oga"];

// ---------------------------------------------------------------------------
// Running external tools
// ---------------------------------------------------------------------------

fn tool(name: &str) -> Command {
    let mut cmd = Command::new(name);
    cmd.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flash
    }
    cmd
}

pub fn ffmpeg_version() -> Result<String, String> {
    let out = tool("ffmpeg").arg("-version").output().map_err(|e| {
        format!("ffmpeg was not found ({e}). Install it and add its bin folder to PATH.")
    })?;
    if !out.status.success() {
        return Err("ffmpeg is installed but returned an error.".into());
    }
    tool("ffprobe")
        .arg("-version")
        .output()
        .map_err(|e| format!("ffprobe was not found ({e}). It ships with ffmpeg; check PATH."))?;
    let text = String::from_utf8_lossy(&out.stdout);
    Ok(text.lines().next().unwrap_or("ffmpeg").to_string())
}

// ---------------------------------------------------------------------------
// Listing a folder
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TrackEntry {
    pub name: String,
    pub rel_dir: String,
    pub path: String,
    pub ext: String,
    pub size: u64,
    pub modified: u64,
}

pub fn ext_of(p: &Path) -> Option<String> {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
}

pub fn list_audio(dir: &Path, recursive: bool) -> Result<Vec<TrackEntry>, String> {
    if !dir.is_dir() {
        return Err(format!("Not a folder: {}", dir.display()));
    }
    let mut out = Vec::new();
    walk(dir, dir, recursive, 0, &mut out)?;
    out.sort_by_key(|t| (t.rel_dir.to_lowercase(), t.name.to_lowercase()));
    Ok(out)
}

fn walk(
    root: &Path,
    dir: &Path,
    recursive: bool,
    depth: u32,
    out: &mut Vec<TrackEntry>,
) -> Result<(), String> {
    let rd = fs::read_dir(dir).map_err(|e| format!("Cannot read {}: {e}", dir.display()))?;
    for entry in rd.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            if recursive && depth < 8 {
                let _ = walk(root, &path, recursive, depth + 1, out);
            }
            continue;
        }
        let Some(ext) = ext_of(&path) else { continue };
        if !AUDIO_EXTS.contains(&ext.as_str()) {
            continue;
        }
        let rel_dir = path
            .parent()
            .and_then(|p| p.strip_prefix(root).ok())
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        let modified = meta
            .modified()
            .ok()
            .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        out.push(TrackEntry {
            name: entry.file_name().to_string_lossy().to_string(),
            rel_dir,
            path: path.to_string_lossy().to_string(),
            ext,
            size: meta.len(),
            modified,
        });
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Probing one file
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProbeInfo {
    pub duration: f64,
    pub codec: String,
    pub bitrate: Option<u64>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u32>,
    pub has_cover: bool,
    pub tags: BTreeMap<String, String>,
    #[serde(skip)]
    pub cover: Option<CoverMeta>,
}

/// Codec and size of the embedded cover picture (needed to re-embed it in Ogg/Opus).
#[derive(Clone, Debug)]
pub struct CoverMeta {
    pub codec: String,
    pub width: u32,
    pub height: u32,
}

fn num(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::String(s) => s.parse().ok(),
        Value::Number(n) => n.as_f64(),
        _ => None,
    }
}

fn collect_tags(v: &Value, into: &mut BTreeMap<String, String>) {
    if let Some(obj) = v.get("tags").and_then(|t| t.as_object()) {
        for (k, val) in obj {
            if let Some(s) = val.as_str() {
                into.entry(k.to_lowercase()).or_insert_with(|| s.to_string());
            }
        }
    }
}

pub fn probe(path: &Path) -> Result<ProbeInfo, String> {
    let out = tool("ffprobe")
        .args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams"])
        .arg(path)
        .output()
        .map_err(|e| format!("Could not run ffprobe: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "ffprobe could not read this file: {}",
            tail(&String::from_utf8_lossy(&out.stderr))
        ));
    }
    let json: Value = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    let streams = json
        .get("streams")
        .and_then(|s| s.as_array())
        .cloned()
        .unwrap_or_default();
    let audio = streams
        .iter()
        .find(|s| s.get("codec_type").and_then(|c| c.as_str()) == Some("audio"))
        .ok_or("This file has no audio stream.")?;
    let format = json.get("format").cloned().unwrap_or(Value::Null);

    let cover_stream = streams.iter().find(|s| {
        s.get("codec_type").and_then(|c| c.as_str()) == Some("video")
            && s.pointer("/disposition/attached_pic").and_then(|d| d.as_i64()) == Some(1)
    });
    let has_cover = cover_stream.is_some();
    let cover = cover_stream.map(|s| CoverMeta {
        codec: s
            .get("codec_name")
            .and_then(|c| c.as_str())
            .unwrap_or("")
            .to_string(),
        width: num(s.get("width")).unwrap_or(0.0) as u32,
        height: num(s.get("height")).unwrap_or(0.0) as u32,
    });

    let duration = num(format.get("duration"))
        .or_else(|| num(audio.get("duration")))
        .unwrap_or(0.0);
    let bitrate = num(audio.get("bit_rate"))
        .or_else(|| num(format.get("bit_rate")))
        .map(|b| b as u64);

    let mut tags = BTreeMap::new();
    collect_tags(&format, &mut tags);
    collect_tags(audio, &mut tags);

    Ok(ProbeInfo {
        duration,
        codec: audio
            .get("codec_name")
            .and_then(|c| c.as_str())
            .unwrap_or("unknown")
            .to_string(),
        bitrate,
        sample_rate: num(audio.get("sample_rate")).map(|n| n as u32),
        channels: num(audio.get("channels")).map(|n| n as u32),
        has_cover,
        tags,
        cover,
    })
}

// ---------------------------------------------------------------------------
// Cutting
// ---------------------------------------------------------------------------

fn default_curve() -> String {
    "qsin".into()
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CutRequest {
    pub path: String,
    pub start: f64,
    pub end: f64,
    #[serde(default)]
    pub fade_in: f64,
    #[serde(default)]
    pub fade_out: f64,
    #[serde(default = "default_curve")]
    pub curve: String,
    #[serde(default)]
    pub lossless: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CutResult {
    pub output: String,
    pub file_name: String,
    pub warning: Option<String>,
}

/// Encoder to use so the edited copy keeps the codec of the original.
/// Returns (encoder name, whether it takes a bitrate).
fn encoder_for(codec: &str) -> Option<(String, bool)> {
    Some(match codec {
        "mp3" => ("libmp3lame".into(), true),
        "opus" => ("libopus".into(), true),
        "vorbis" => ("libvorbis".into(), true),
        "aac" => ("aac".into(), true),
        "wmav2" => ("wmav2".into(), true),
        "wmav1" => ("wmav1".into(), true),
        "flac" => ("flac".into(), false),
        "alac" => ("alac".into(), false),
        c if c.starts_with("pcm_") => (c.to_string(), false),
        _ => return None,
    })
}

fn bitrate_arg(codec: &str, bitrate: Option<u64>) -> String {
    let max = match codec {
        "mp3" => 320_000,
        "opus" => 256_000,
        _ => 320_000,
    };
    let b = bitrate.unwrap_or(192_000).clamp(64_000, max);
    format!("{}k", (b + 500) / 1000)
}

/// How the cover picture travels into the edited copy.
#[derive(Debug, Clone)]
pub enum CoverMode {
    None,
    /// Copy the picture as an attached-picture stream (mp3, m4a, flac).
    Stream,
    /// Ogg/Opus: tags and picture come from this ffmetadata file.
    VorbisBlock(PathBuf),
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = ((chunk[0] as u32) << 16) | (b1 << 8) | b2;
        out.push(B64[((n >> 18) & 63) as usize] as char);
        out.push(B64[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { B64[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[(n & 63) as usize] as char } else { '=' });
    }
    out
}

/// FLAC "picture" block (type 3 = front cover), as used by Vorbis/Opus comments.
pub fn picture_block(mime: &str, width: u32, height: u32, data: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(data.len() + mime.len() + 40);
    v.extend_from_slice(&3u32.to_be_bytes());
    v.extend_from_slice(&(mime.len() as u32).to_be_bytes());
    v.extend_from_slice(mime.as_bytes());
    v.extend_from_slice(&0u32.to_be_bytes()); // empty description
    v.extend_from_slice(&width.to_be_bytes());
    v.extend_from_slice(&height.to_be_bytes());
    v.extend_from_slice(&24u32.to_be_bytes()); // colour depth
    v.extend_from_slice(&0u32.to_be_bytes()); // not indexed
    v.extend_from_slice(&(data.len() as u32).to_be_bytes());
    v.extend_from_slice(data);
    v
}

fn ffmeta_escape(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '=' | ';' | '#' | '\\' | '\n' => {
                o.push('\\');
                o.push(c);
            }
            '\r' => {}
            _ => o.push(c),
        }
    }
    o
}

/// Text for ffmpeg's `-f ffmetadata` input.
pub fn ffmetadata_text(tags: &BTreeMap<String, String>, picture_b64: Option<&str>) -> String {
    let mut s = String::from(";FFMETADATA1\n");
    for (k, v) in tags {
        if k.eq_ignore_ascii_case("metadata_block_picture") {
            continue;
        }
        s.push_str(&format!("{}={}\n", ffmeta_escape(k), ffmeta_escape(v)));
    }
    if let Some(p) = picture_b64 {
        s.push_str("METADATA_BLOCK_PICTURE=");
        s.push_str(&ffmeta_escape(p));
        s.push('\n');
    }
    s
}

fn extract_cover(input: &Path) -> Result<Vec<u8>, String> {
    let out = tool("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(input)
        .args(["-map", "0:v:0", "-c", "copy", "-frames:v", "1", "-f", "image2pipe", "pipe:1"])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() || out.stdout.is_empty() {
        return Err("could not extract the picture".into());
    }
    Ok(out.stdout)
}

/// Writes the temporary ffmetadata file (all tags + cover) used for Ogg/Opus output.
fn prepare_vorbis_cover(input: &Path, info: &ProbeInfo) -> Result<PathBuf, String> {
    let meta = info.cover.as_ref().ok_or("no picture info")?;
    let mime = match meta.codec.as_str() {
        "mjpeg" => "image/jpeg",
        "png" => "image/png",
        other => return Err(format!("unsupported picture format '{other}'")),
    };
    let data = extract_cover(input)?;
    let block = picture_block(mime, meta.width, meta.height, &data);
    let text = ffmetadata_text(&info.tags, Some(&base64(&block)));
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!(
        "music-trimmer-{}-{nanos}.ffmeta",
        std::process::id()
    ));
    fs::write(&path, text).map_err(|e| e.to_string())?;
    Ok(path)
}

pub fn build_args(
    req: &CutRequest,
    info: &ProbeInfo,
    input: &Path,
    output: &Path,
    cover: &CoverMode,
) -> Result<Vec<OsString>, String> {
    if !req.start.is_finite() || !req.end.is_finite() {
        return Err("Start and end must be numbers.".into());
    }
    let start = req.start.max(0.0);
    let end = if info.duration > 0.0 {
        req.end.min(info.duration)
    } else {
        req.end
    };
    let dur = end - start;
    if dur < 0.1 {
        return Err("The selection is too short (minimum 0.1 s).".into());
    }
    let fade_in = req.fade_in.clamp(0.0, dur);
    let fade_out = req.fade_out.clamp(0.0, dur);
    let curve = match req.curve.as_str() {
        "tri" | "qsin" | "hsin" => req.curve.as_str(),
        _ => "qsin",
    };
    let ext = ext_of(output).unwrap_or_default();

    let mut a: Vec<OsString> = Vec::new();
    let mut push = |s: &str| a.push(s.into());

    push("-hide_banner");
    push("-nostdin");
    push("-loglevel");
    push("error");
    push("-n"); // never overwrite anything
    push("-ss");
    push(&format!("{start:.3}"));
    drop(push);
    a.push("-i".into());
    a.push(input.as_os_str().to_owned());
    if let CoverMode::VorbisBlock(meta) = cover {
        // second input: a text file with every tag + the cover picture (input #1)
        a.push("-f".into());
        a.push("ffmetadata".into());
        a.push("-i".into());
        a.push(meta.as_os_str().to_owned());
    }
    let mut push = |s: &str| a.push(s.into());
    push("-t");
    push(&format!("{dur:.3}"));

    // streams: first audio stream (+ cover picture if we can keep it)
    push("-map");
    push("0:a:0");
    let stream_cover = matches!(cover, CoverMode::Stream);
    if stream_cover {
        push("-map");
        push("0:v:0?");
    }
    // tags: copy everything from the source file; chapters would be wrong after a cut
    push("-map_metadata");
    push(if matches!(cover, CoverMode::VorbisBlock(_)) { "1" } else { "0" });
    push("-map_chapters");
    push("-1");

    if req.lossless {
        if fade_in > 0.0 || fade_out > 0.0 {
            return Err(
                "Fades need re-encoding. Turn off the lossless cut or set both fades to 0.".into(),
            );
        }
        push("-c");
        push("copy");
    } else {
        let (enc, takes_bitrate) = encoder_for(&info.codec).ok_or_else(|| {
            format!(
                "Fades and re-encoding are not supported for '{}' files. Use the lossless cut instead.",
                info.codec
            )
        })?;
        push("-c:a");
        push(&enc);
        if takes_bitrate {
            push("-b:a");
            push(&bitrate_arg(&info.codec, info.bitrate));
        }
        if stream_cover {
            push("-c:v");
            push("copy");
        }
        let mut filters: Vec<String> = Vec::new();
        if fade_in > 0.0 {
            filters.push(format!("afade=t=in:st=0:d={fade_in:.3}:curve={curve}"));
        }
        if fade_out > 0.0 {
            filters.push(format!(
                "afade=t=out:st={:.3}:d={fade_out:.3}:curve={curve}",
                dur - fade_out
            ));
        }
        if !filters.is_empty() {
            push("-af");
            push(&filters.join(","));
        }
    }
    if stream_cover {
        push("-disposition:v:0");
        push("attached_pic");
    }
    if ext == "mp3" {
        // ID3v2.3 is the version every player (and Windows Explorer) understands
        push("-id3v2_version");
        push("3");
    }
    a.push(output.as_os_str().to_owned());
    Ok(a)
}

/// "Song (edited).mp3", then "Song (edited 2).mp3", ...
/// Editing an already-edited copy continues the numbering instead of stacking suffixes.
pub fn unique_output_path(input: &Path) -> Result<PathBuf, String> {
    let dir = input.parent().ok_or("File has no folder.")?;
    let stem = input
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or("Bad file name.")?;
    let ext = input.extension().and_then(|s| s.to_str()).unwrap_or("");
    let base = strip_edited_suffix(stem);
    for n in 1..10_000u32 {
        let label = if n == 1 {
            "edited".to_string()
        } else {
            format!("edited {n}")
        };
        let name = if ext.is_empty() {
            format!("{base} ({label})")
        } else {
            format!("{base} ({label}).{ext}")
        };
        let candidate = dir.join(name);
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err("Too many edited copies of this file already exist.".into())
}

fn strip_edited_suffix(stem: &str) -> &str {
    if let Some(idx) = stem.rfind(" (edited") {
        let tail = &stem[idx..];
        if tail.ends_with(')') {
            let mid = &tail[" (edited".len()..tail.len() - 1];
            let ok = mid.is_empty()
                || (mid.starts_with(' ')
                    && mid.len() > 1
                    && mid[1..].chars().all(|c| c.is_ascii_digit()));
            if ok && idx > 0 {
                return &stem[..idx];
            }
        }
    }
    stem
}

fn tail(s: &str) -> String {
    let lines: Vec<&str> = s.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(6);
    lines[start..].join("\n")
}

fn run_ffmpeg(args: &[OsString]) -> Result<(), String> {
    let out = tool("ffmpeg")
        .args(args)
        .output()
        .map_err(|e| format!("Could not run ffmpeg: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!(
            "ffmpeg failed:\n{}",
            tail(&String::from_utf8_lossy(&out.stderr))
        ))
    }
}

pub fn cut(req: &CutRequest) -> Result<CutResult, String> {
    let input = PathBuf::from(&req.path);
    if !input.is_file() {
        return Err(format!("File not found: {}", req.path));
    }
    let info = probe(&input)?;
    let output = unique_output_path(&input)?;
    let ext = ext_of(&input).unwrap_or_default();

    let mut warning: Option<String> = None;
    let mut meta_file: Option<PathBuf> = None;
    let mut mode = CoverMode::None;
    if info.has_cover {
        if COVER_STREAM_EXTS.contains(&ext.as_str()) {
            mode = CoverMode::Stream;
        } else if COVER_VORBIS_EXTS.contains(&ext.as_str()) {
            match prepare_vorbis_cover(&input, &info) {
                Ok(p) => {
                    meta_file = Some(p.clone());
                    mode = CoverMode::VorbisBlock(p);
                }
                Err(e) => {
                    warning = Some(format!(
                        "The cover picture could not be copied ({e}). All text tags were kept."
                    ))
                }
            }
        } else {
            warning = Some(
                "Cover pictures are not copied for this file type. All text tags were kept.".into(),
            );
        }
    }

    let result: Result<(), String> = loop {
        let args = match build_args(req, &info, &input, &output, &mode) {
            Ok(a) => a,
            Err(e) => break Err(e),
        };
        match run_ffmpeg(&args) {
            Ok(()) => break Ok(()),
            Err(e) => {
                let _ = fs::remove_file(&output); // half-written file; it did not exist before
                if !matches!(mode, CoverMode::None) {
                    // Retry without the cover picture rather than failing the whole edit.
                    mode = CoverMode::None;
                    warning = Some(
                        "The cover picture could not be copied. All text tags were kept.".into(),
                    );
                    continue;
                }
                break Err(e);
            }
        }
    };
    if let Some(p) = meta_file {
        let _ = fs::remove_file(p);
    }
    result?;

    Ok(CutResult {
        file_name: output
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
        output: output.to_string_lossy().to_string(),
        warning,
    })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("music-trimmer-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn edited_suffix_is_stripped() {
        assert_eq!(strip_edited_suffix("Song"), "Song");
        assert_eq!(strip_edited_suffix("Song (edited)"), "Song");
        assert_eq!(strip_edited_suffix("Song (edited 7)"), "Song");
        assert_eq!(strip_edited_suffix("Song (edited version)"), "Song (edited version)");
        assert_eq!(strip_edited_suffix("Song (live)"), "Song (live)");
    }

    #[test]
    fn output_names_count_up() {
        let d = scratch("names");
        let src = d.join("Song.mp3");
        fs::write(&src, b"x").unwrap();
        let first = unique_output_path(&src).unwrap();
        assert_eq!(first.file_name().unwrap(), "Song (edited).mp3");
        fs::write(&first, b"x").unwrap();
        let second = unique_output_path(&src).unwrap();
        assert_eq!(second.file_name().unwrap(), "Song (edited 2).mp3");
        // editing the edited copy continues the numbering
        let third = unique_output_path(&first).unwrap();
        assert_eq!(third.file_name().unwrap(), "Song (edited 2).mp3");
        let _ = fs::remove_dir_all(&d);
    }

    fn have_ffmpeg() -> bool {
        ffmpeg_version().is_ok()
    }

    fn make_source(dir: &Path, file: &str, acodec: &str) -> PathBuf {
        let out = dir.join(file);
        let cover = dir.join("cover.jpg");
        if !cover.exists() {
            let st = Command::new("ffmpeg")
                .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=200x200"])
                .args(["-frames:v", "1"])
                .arg(&cover)
                .status()
                .unwrap();
            assert!(st.success(), "could not create cover.jpg");
        }
        let ext = file.rsplit('.').next().unwrap();
        let mut c = Command::new("ffmpeg");
        c.args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=12"]);
        if ext == "opus" {
            // Opus files store covers as a METADATA_BLOCK_PICTURE tag, so build the fixture that way.
            let jpeg = fs::read(&cover).unwrap();
            let b64 = base64(&picture_block("image/jpeg", 200, 200, &jpeg));
            let mut tags = BTreeMap::new();
            tags.insert("title".to_string(), "Hello World".to_string());
            tags.insert("artist".to_string(), "Test Artist".to_string());
            tags.insert("album".to_string(), "Test Album".to_string());
            let meta = dir.join("fixture.ffmeta");
            fs::write(&meta, ffmetadata_text(&tags, Some(&b64))).unwrap();
            c.args(["-f", "ffmetadata", "-i"])
                .arg(&meta)
                .args(["-map", "0:a", "-map_metadata", "1", "-c:a", acodec]);
        } else {
            c.arg("-i")
                .arg(&cover)
                .args(["-map", "0:a", "-map", "1:v", "-c:a", acodec, "-c:v", "copy"])
                .args(["-disposition:v", "attached_pic"])
                .args(["-metadata", "title=Hello World", "-metadata", "artist=Test Artist"])
                .args(["-metadata", "album=Test Album"]);
            if ext == "mp3" {
                c.args(["-id3v2_version", "3"]);
            }
        }
        let st = c.arg(&out).status().unwrap();
        assert!(st.success(), "could not create {file}");
        let src = probe(&out).unwrap();
        assert!((src.duration - 12.0).abs() < 0.3, "{file}: fixture duration {}", src.duration);
        assert!(src.has_cover, "{file}: fixture has no cover");
        assert_eq!(src.tags.get("title").map(String::as_str), Some("Hello World"), "{file}: {:?}", src.tags);
        out
    }

    fn roundtrip(file: &str, acodec: &str, lossless: bool, fade: f64) {
        let d = scratch(file);
        let src = make_source(&d, file, acodec);
        let before = fs::read(&src).unwrap();
        let req = CutRequest {
            path: src.to_string_lossy().to_string(),
            start: 2.0,
            end: 8.0,
            fade_in: fade,
            fade_out: fade,
            curve: "qsin".into(),
            lossless,
        };
        let res = cut(&req).unwrap();
        assert!(res.warning.is_none(), "{file}: {:?}", res.warning);
        assert!(res.file_name.contains("(edited)"));
        // original untouched
        assert_eq!(before, fs::read(&src).unwrap());
        let info = probe(Path::new(&res.output)).unwrap();
        assert!((info.duration - 6.0).abs() < 0.15, "{file}: duration {}", info.duration);
        assert_eq!(info.tags.get("title").map(String::as_str), Some("Hello World"), "{file}: {:?}", info.tags);
        assert_eq!(info.tags.get("artist").map(String::as_str), Some("Test Artist"));
        assert_eq!(info.tags.get("album").map(String::as_str), Some("Test Album"));
        assert!(info.has_cover, "{file}: cover lost");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn mp3_reencode_with_fades_keeps_tags_and_cover() {
        if have_ffmpeg() {
            roundtrip("a.mp3", "libmp3lame", false, 1.5);
        }
    }

    #[test]
    fn mp3_lossless_cut() {
        if have_ffmpeg() {
            roundtrip("b.mp3", "libmp3lame", true, 0.0);
        }
    }

    #[test]
    fn opus_reencode_with_fades_keeps_tags_and_cover() {
        if have_ffmpeg() {
            roundtrip("c.opus", "libopus", false, 1.5);
        }
    }

    #[test]
    fn opus_lossless_cut() {
        if have_ffmpeg() {
            roundtrip("d.opus", "libopus", true, 0.0);
        }
    }

    #[test]
    fn m4a_and_flac_keep_tags_and_cover() {
        if have_ffmpeg() {
            roundtrip("e.m4a", "aac", false, 1.0);
            roundtrip("f.flac", "flac", false, 1.0);
        }
    }

    #[test]
    fn lossless_with_fade_is_rejected() {
        if !have_ffmpeg() {
            return;
        }
        let d = scratch("reject");
        let src = make_source(&d, "g.mp3", "libmp3lame");
        let req = CutRequest {
            path: src.to_string_lossy().to_string(),
            start: 0.0,
            end: 5.0,
            fade_in: 0.0,
            fade_out: 2.0,
            curve: "qsin".into(),
            lossless: true,
        };
        assert!(cut(&req).is_err());
        let _ = fs::remove_dir_all(&d);
    }
}
