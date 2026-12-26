//! Reading and writing tags (with lofty), cover thumbnails, and deleting to the Recycle Bin.
//!
//! No Tauri types in here, so it can be tested on its own.

use crate::audio::{base64, ext_of, AUDIO_EXTS};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use lofty::config::WriteOptions;
use lofty::file::{AudioFile, TaggedFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::prelude::{Accessor, ItemKey};
use lofty::tag::items::Timestamp;
use lofty::tag::Tag;
use serde::{Deserialize, Serialize};
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};

const THUMB: u32 = 96;
const MAX_COVER_BYTES: usize = 25 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TrackMeta {
    pub path: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub genre: String,
    pub comment: String,
    pub year: Option<u32>,
    pub track: Option<u32>,
    pub track_total: Option<u32>,
    pub disc: Option<u32>,
    pub disc_total: Option<u32>,
    /// Seconds.
    pub duration: f64,
    pub has_cover: bool,
    /// Small square JPEG as a data URL, when the cover could be decoded.
    pub cover: Option<String>,
    /// Set when the file could not be read; every other field is then empty.
    pub error: Option<String>,
}

fn text(tag: &Tag, key: ItemKey) -> String {
    tag.get_string(key).unwrap_or("").trim().to_string()
}

fn thumbnail(data: &[u8]) -> Option<String> {
    if data.is_empty() || data.len() > MAX_COVER_BYTES {
        return None;
    }
    let img = image::load_from_memory(data).ok()?;
    let img = image::DynamicImage::ImageRgb8(img.resize_to_fill(THUMB, THUMB, FilterType::Triangle).to_rgb8());
    let mut out = Vec::new();
    img.write_with_encoder(JpegEncoder::new_with_quality(&mut out, 82)).ok()?;
    Some(format!("data:image/jpeg;base64,{}", base64(&out)))
}

fn pick_cover(tag: &Tag) -> Option<&Picture> {
    tag.get_picture_type(PictureType::CoverFront)
        .or_else(|| tag.pictures().first())
}

fn meta_from(path: &Path, tagged: &TaggedFile, with_thumb: bool) -> TrackMeta {
    let mut m = TrackMeta {
        path: path.to_string_lossy().to_string(),
        duration: tagged.properties().duration().as_secs_f64(),
        ..Default::default()
    };
    if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
        m.title = tag.title().map(|s| s.trim().to_string()).unwrap_or_default();
        m.artist = tag.artist().map(|s| s.trim().to_string()).unwrap_or_default();
        m.album = tag.album().map(|s| s.trim().to_string()).unwrap_or_default();
        m.genre = tag.genre().map(|s| s.trim().to_string()).unwrap_or_default();
        m.comment = tag.comment().map(|s| s.trim().to_string()).unwrap_or_default();
        m.album_artist = text(tag, ItemKey::AlbumArtist);
        m.year = tag.date().map(|d| d.year as u32).filter(|y| *y > 0);
        m.track = tag.track();
        m.track_total = tag.track_total();
        m.disc = tag.disk();
        m.disc_total = tag.disk_total();
        if let Some(pic) = pick_cover(tag) {
            m.has_cover = true;
            if with_thumb {
                m.cover = thumbnail(pic.data());
            }
        }
    }
    m
}

pub fn read_one(path: &Path, with_thumb: bool) -> TrackMeta {
    let attempt = catch_unwind(AssertUnwindSafe(|| match lofty::read_from_path(path) {
        Ok(t) => Ok(meta_from(path, &t, with_thumb)),
        Err(e) => Err(e.to_string()),
    }));
    match attempt {
        Ok(Ok(m)) => m,
        Ok(Err(e)) => TrackMeta {
            path: path.to_string_lossy().to_string(),
            error: Some(e),
            ..Default::default()
        },
        Err(_) => TrackMeta {
            path: path.to_string_lossy().to_string(),
            error: Some("This file's tags could not be read.".into()),
            ..Default::default()
        },
    }
}

/// Reads many files on a few threads. Results are in the same order as `paths`.
pub fn read_many(paths: &[String], with_thumb: bool) -> Vec<TrackMeta> {
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2)
        .clamp(1, 4)
        .min(paths.len().max(1));
    let chunk = paths.len().div_ceil(threads).max(1);
    let mut out = Vec::with_capacity(paths.len());
    std::thread::scope(|s| {
        let handles: Vec<_> = paths
            .chunks(chunk)
            .map(|part| {
                s.spawn(move || {
                    part.iter()
                        .map(|p| read_one(Path::new(p), with_thumb))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        for h in handles {
            out.extend(h.join().unwrap_or_default());
        }
    });
    out
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TagEdit {
    pub path: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub album_artist: String,
    #[serde(default)]
    pub genre: String,
    #[serde(default)]
    pub comment: String,
    pub year: Option<u32>,
    pub track: Option<u32>,
    pub track_total: Option<u32>,
    pub disc: Option<u32>,
    pub disc_total: Option<u32>,
    /// "keep" (default), "remove" or "replace".
    #[serde(default)]
    pub cover_action: String,
    /// Image file to use when cover_action is "replace".
    pub cover_path: Option<String>,
}

/// Change a text field only when the user actually changed it, so values the form cannot
/// show faithfully (for example a second artist) are left alone.
fn set_text(tag: &mut Tag, key: ItemKey, current: &str, wanted: &str) {
    let wanted = wanted.trim();
    if wanted == current {
        return;
    }
    if wanted.is_empty() {
        tag.remove_key(key);
    } else {
        tag.insert_text(key, wanted.to_string());
    }
}

fn mime_of(data: &[u8]) -> Option<MimeType> {
    if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(MimeType::Jpeg)
    } else if data.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some(MimeType::Png)
    } else {
        None
    }
}

fn apply_edit(tagged: &mut TaggedFile, edit: &TagEdit) -> Result<(), String> {
    let ttype = tagged.primary_tag_type();
    if tagged.tag(ttype).is_none() {
        // The file only has a secondary tag (for example just ID3v1): carry its values over.
        let mut fresh = match tagged.first_tag() {
            Some(t) => t.clone(),
            None => Tag::new(ttype),
        };
        fresh.re_map(ttype);
        tagged.insert_tag(fresh);
    }
    let tag = tagged.tag_mut(ttype).ok_or("This file type does not support tags.")?;

    let cur = |k: ItemKey, t: &Tag| t.get_string(k).unwrap_or("").trim().to_string();
    let cur_title = cur(ItemKey::TrackTitle, tag);
    let cur_artist = cur(ItemKey::TrackArtist, tag);
    let cur_album = cur(ItemKey::AlbumTitle, tag);
    let cur_album_artist = cur(ItemKey::AlbumArtist, tag);
    let cur_genre = cur(ItemKey::Genre, tag);
    let cur_comment = cur(ItemKey::Comment, tag);
    set_text(tag, ItemKey::TrackTitle, &cur_title, &edit.title);
    set_text(tag, ItemKey::TrackArtist, &cur_artist, &edit.artist);
    set_text(tag, ItemKey::AlbumTitle, &cur_album, &edit.album);
    set_text(tag, ItemKey::AlbumArtist, &cur_album_artist, &edit.album_artist);
    set_text(tag, ItemKey::Genre, &cur_genre, &edit.genre);
    set_text(tag, ItemKey::Comment, &cur_comment, &edit.comment);

    // Year: keep a full date (2024-05-01) as it is when the year was not touched.
    let cur_year = tag.date().map(|d| d.year as u32).filter(|y| *y > 0);
    if edit.year != cur_year {
        match edit.year {
            Some(y) if (1..=9999).contains(&y) => tag.set_date(Timestamp {
                year: y as u16,
                ..Default::default()
            }),
            Some(_) => return Err("The year must be between 1 and 9999.".into()),
            None => tag.remove_date(),
        }
    }
    if edit.track != tag.track() {
        match edit.track {
            Some(n) => tag.set_track(n),
            None => tag.remove_track(),
        }
    }
    if edit.track_total != tag.track_total() {
        match edit.track_total {
            Some(n) => tag.set_track_total(n),
            None => tag.remove_track_total(),
        }
    }
    if edit.disc != tag.disk() {
        match edit.disc {
            Some(n) => tag.set_disk(n),
            None => tag.remove_disk(),
        }
    }
    if edit.disc_total != tag.disk_total() {
        match edit.disc_total {
            Some(n) => tag.set_disk_total(n),
            None => tag.remove_disk_total(),
        }
    }

    match edit.cover_action.as_str() {
        "remove" => {
            while tag.picture_count() > 0 {
                tag.remove_picture(0);
            }
        }
        "replace" => {
            let p = edit.cover_path.as_deref().ok_or("No cover picture was chosen.")?;
            let data = fs::read(p).map_err(|e| format!("Could not read the cover picture: {e}"))?;
            if data.len() > MAX_COVER_BYTES {
                return Err("The cover picture is too large (maximum 25 MB).".into());
            }
            let mime = mime_of(&data).ok_or("The cover must be a JPEG or PNG picture.")?;
            while tag.picture_count() > 0 {
                tag.remove_picture(0);
            }
            tag.push_picture(
                Picture::unchecked(data)
                    .pic_type(PictureType::CoverFront)
                    .mime_type(mime)
                    .build(),
            );
        }
        _ => {}
    }
    Ok(())
}

fn friendly_io(e: &dyn std::fmt::Display) -> String {
    let s = e.to_string();
    if s.contains("os error 32") || s.contains("os error 5") || s.to_lowercase().contains("being used") {
        format!("The file is in use by another program, so it cannot be changed right now. Close it there and try again. ({s})")
    } else {
        s
    }
}

pub fn write_tags(edit: &TagEdit) -> Result<TrackMeta, String> {
    let path = PathBuf::from(&edit.path);
    if !path.is_file() {
        return Err(format!("File not found: {}", edit.path));
    }
    let ext = ext_of(&path).unwrap_or_default();
    if !AUDIO_EXTS.contains(&ext.as_str()) {
        return Err("This is not a supported audio file.".into());
    }
    let mut tagged = lofty::read_from_path(&path).map_err(|e| format!("Could not read the tags: {e}"))?;
    apply_edit(&mut tagged, edit)?;

    // Tags are written in place. Keep a safety copy so a failure half way can never cost the song.
    let backup = path.with_extension(format!("{ext}.tagbackup"));
    fs::copy(&path, &backup).map_err(|e| friendly_io(&e))?;
    let saved = tagged.save_to_path(&path, WriteOptions::default());
    match saved {
        Ok(()) => {
            let _ = fs::remove_file(&backup);
        }
        Err(e) => {
            let msg = friendly_io(&e);
            // Put the original bytes back. Do not delete the backup if restoring fails.
            if fs::copy(&backup, &path).is_ok() {
                let _ = fs::remove_file(&backup);
                return Err(format!("Could not save the tags. The file was left as it was. {msg}"));
            }
            return Err(format!(
                "Could not save the tags, and the file could not be restored automatically. A copy of the original is at {}. {msg}",
                backup.display()
            ));
        }
    }
    Ok(read_one(&path, true))
}

/// Thumbnail of a picture file the user picked as a new cover (shown in the tag window).
pub fn cover_preview(path: &Path) -> Result<String, String> {
    let data = fs::read(path).map_err(|e| format!("Could not read the picture: {e}"))?;
    if data.len() > MAX_COVER_BYTES {
        return Err("The cover picture is too large (maximum 25 MB).".into());
    }
    if mime_of(&data).is_none() {
        return Err("The cover must be a JPEG or PNG picture.".into());
    }
    thumbnail(&data).ok_or_else(|| "This picture could not be opened.".into())
}

// ---------------------------------------------------------------------------
// Deleting
// ---------------------------------------------------------------------------

/// Moves an audio file to the Recycle Bin (never a permanent delete).
pub fn delete_to_trash(path: &Path) -> Result<(), String> {
    if !path.is_file() {
        return Err(format!("File not found: {}", path.display()));
    }
    let ext = ext_of(path).unwrap_or_default();
    if !AUDIO_EXTS.contains(&ext.as_str()) {
        return Err("Only audio files can be deleted from here.".into());
    }
    trash::delete(path).map_err(|e| format!("Could not move the file to the Recycle Bin: {}", friendly_io(&e)))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::{ffmetadata_text, picture_block, probe};
    use std::collections::BTreeMap;
    use std::process::Command;

    fn have_ffmpeg() -> bool {
        crate::audio::ffmpeg_version().is_ok()
    }

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("music-trimmer-meta-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn ff(args: &[&str]) {
        let st = Command::new("ffmpeg").args(["-y", "-loglevel", "error"]).args(args).status().unwrap();
        assert!(st.success(), "ffmpeg {args:?} failed");
    }

    fn cover(dir: &Path, name: &str, size: u32, png: bool) -> PathBuf {
        let p = dir.join(name);
        let src = format!("testsrc=s={size}x{size}");
        let _ = png;
        ff(&["-f", "lavfi", "-i", &src, "-frames:v", "1", p.to_str().unwrap()]);
        p
    }

    /// A 10 s tagged song with a cover, in the requested container.
    fn song(dir: &Path, file: &str) -> PathBuf {
        let out = dir.join(file);
        let ext = file.rsplit('.').next().unwrap();
        let jpg = cover(dir, "cover.jpg", 400, false);
        let tags = [
            ("title", "Original Title"),
            ("artist", "Original Artist"),
            ("album", "Original Album"),
            ("date", "2001"),
            ("track", "2/9"),
            ("genre", "Rock"),
            ("comment", "keep me"),
        ];
        if ext == "opus" {
            let jpeg = fs::read(&jpg).unwrap();
            let b64 = base64(&picture_block("image/jpeg", 400, 400, &jpeg));
            let mut m = BTreeMap::new();
            for (k, v) in tags {
                m.insert(k.to_string(), v.to_string());
            }
            // Vorbis comments name the track number separately
            m.remove("track");
            m.insert("tracknumber".into(), "2".into());
            m.insert("tracktotal".into(), "9".into());
            let meta = dir.join("fixture.ffmeta");
            fs::write(&meta, ffmetadata_text(&m, Some(&b64))).unwrap();
            ff(&["-f", "lavfi", "-i", "sine=frequency=440:duration=10", "-f", "ffmetadata", "-i", meta.to_str().unwrap(),
                 "-map", "0:a", "-map_metadata", "1", "-c:a", "libopus", out.to_str().unwrap()]);
        } else {
            let mut a: Vec<String> = ["-f", "lavfi", "-i", "sine=frequency=440:duration=10", "-i", jpg.to_str().unwrap(),
                "-map", "0:a", "-map", "1:v", "-c:v", "copy", "-disposition:v", "attached_pic"]
                .iter().map(|s| s.to_string()).collect();
            let codec = match ext { "mp3" => "libmp3lame", "m4a" => "aac", "flac" => "flac", _ => "copy" };
            a.extend(["-c:a".into(), codec.into()]);
            for (k, v) in tags {
                a.extend(["-metadata".into(), format!("{k}={v}")]);
            }
            if ext == "mp3" {
                a.extend(["-id3v2_version".into(), "3".into()]);
            }
            a.push(out.to_str().unwrap().to_string());
            let refs: Vec<&str> = a.iter().map(String::as_str).collect();
            ff(&refs);
        }
        out
    }

    fn plays_cleanly(p: &Path) -> bool {
        Command::new("ffmpeg")
            .args(["-v", "error", "-i"]).arg(p).args(["-f", "null", "-"])
            .output()
            .map(|o| o.status.success() && o.stderr.is_empty())
            .unwrap_or(false)
    }

    fn edit_for(p: &Path) -> TagEdit {
        let m = read_one(p, false);
        TagEdit {
            path: p.to_string_lossy().to_string(),
            title: m.title, artist: m.artist, album: m.album, album_artist: m.album_artist,
            genre: m.genre, comment: m.comment, year: m.year, track: m.track,
            track_total: m.track_total, disc: m.disc, disc_total: m.disc_total,
            cover_action: "keep".into(), cover_path: None,
        }
    }

    #[test]
    fn reads_every_format() {
        if !have_ffmpeg() { return; }
        for f in ["a.mp3", "b.opus", "c.flac", "d.m4a"] {
            let d = scratch(&format!("read-{f}"));
            let p = song(&d, f);
            let m = read_one(&p, true);
            assert!(m.error.is_none(), "{f}: {:?}", m.error);
            assert_eq!(m.title, "Original Title", "{f}");
            assert_eq!(m.artist, "Original Artist", "{f}");
            assert_eq!(m.album, "Original Album", "{f}");
            assert_eq!(m.year, Some(2001), "{f}");
            assert_eq!(m.track, Some(2), "{f}");
            assert_eq!(m.track_total, Some(9), "{f}");
            assert_eq!(m.genre, "Rock", "{f}");
            assert!((m.duration - 10.0).abs() < 0.3, "{f}: {}", m.duration);
            assert!(m.has_cover, "{f}: no cover");
            let c = m.cover.as_deref().unwrap_or_else(|| panic!("{f}: no thumbnail"));
            assert!(c.starts_with("data:image/jpeg;base64,"));
            assert!(c.len() < 12_000, "{f}: thumbnail too big ({} chars)", c.len());
            let _ = fs::remove_dir_all(&d);
        }
    }

    #[test]
    fn unreadable_file_reports_error_instead_of_failing() {
        let d = scratch("bad");
        let p = d.join("broken.mp3");
        fs::write(&p, b"this is not audio").unwrap();
        let m = read_one(&p, true);
        assert!(m.error.is_some());
        let many = read_many(&[p.to_string_lossy().to_string(), "/no/such/file.mp3".into()], true);
        assert_eq!(many.len(), 2);
        assert!(many.iter().all(|m| m.error.is_some()));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn read_many_keeps_order() {
        if !have_ffmpeg() { return; }
        let d = scratch("many");
        let a = song(&d, "a.mp3");
        let b = song(&d, "b.flac");
        let c = song(&d, "c.opus");
        let paths: Vec<String> = [&c, &a, &b].iter().map(|p| p.to_string_lossy().to_string()).collect();
        let got = read_many(&paths, false);
        assert_eq!(got.iter().map(|m| m.path.clone()).collect::<Vec<_>>(), paths);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn editing_tags_changes_only_what_was_edited() {
        if !have_ffmpeg() { return; }
        for f in ["a.mp3", "b.opus", "c.flac", "d.m4a"] {
            let d = scratch(&format!("edit-{f}"));
            let p = song(&d, f);
            let before = probe(&p).unwrap();
            let mut e = edit_for(&p);
            e.title = "Brand New Title".into();
            e.artist = "Ünïcode Artíst & Co".into();
            e.year = Some(1999);
            e.track = Some(5);
            e.disc = Some(2);
            e.comment = String::new(); // cleared
            let m = write_tags(&e).unwrap_or_else(|er| panic!("{f}: {er}"));
            assert_eq!(m.title, "Brand New Title", "{f}");
            assert_eq!(m.artist, "Ünïcode Artíst & Co", "{f}");
            assert_eq!(m.year, Some(1999), "{f}");
            assert_eq!(m.track, Some(5), "{f}");
            assert_eq!(m.track_total, Some(9), "{f}: total must survive");
            assert_eq!(m.disc, Some(2), "{f}");
            assert_eq!(m.comment, "", "{f}: comment should be cleared");
            assert_eq!(m.album, "Original Album", "{f}: untouched field changed");
            assert_eq!(m.genre, "Rock", "{f}: untouched field changed");
            assert!(m.has_cover, "{f}: cover lost by a text edit");
            assert!(plays_cleanly(&p), "{f}: file no longer decodes cleanly");
            let after = probe(&p).unwrap();
            assert!((after.duration - before.duration).abs() < 0.1, "{f}: duration changed");
            assert!(!p.with_extension(format!("{}.tagbackup", f.rsplit('.').next().unwrap())).exists(), "{f}: backup left behind");
            // ffprobe (independent reader) agrees
            assert_eq!(after.tags.get("title").map(String::as_str), Some("Brand New Title"), "{f}: {:?}", after.tags);
            let _ = fs::remove_dir_all(&d);
        }
    }

    #[test]
    fn cover_replace_and_remove() {
        if !have_ffmpeg() { return; }
        for f in ["a.mp3", "b.opus", "c.flac", "d.m4a"] {
            let d = scratch(&format!("cover-{f}"));
            let p = song(&d, f);
            let new_cover = d.join("new.png");
            ff(&["-f", "lavfi", "-i", "color=c=blue:s=300x300", "-frames:v", "1", new_cover.to_str().unwrap()]);
            let old = read_one(&p, true).cover.unwrap();

            let mut e = edit_for(&p);
            e.cover_action = "replace".into();
            e.cover_path = Some(new_cover.to_string_lossy().to_string());
            let m = write_tags(&e).unwrap_or_else(|er| panic!("{f}: {er}"));
            assert!(m.has_cover, "{f}");
            assert_ne!(m.cover.unwrap(), old, "{f}: cover did not change");
            assert!(plays_cleanly(&p), "{f}");

            let mut e = edit_for(&p);
            e.cover_action = "remove".into();
            let m = write_tags(&e).unwrap_or_else(|er| panic!("{f}: {er}"));
            assert!(!m.has_cover, "{f}: cover still there");
            assert_eq!(m.title, "Original Title", "{f}");
            assert!(plays_cleanly(&p), "{f}");
            let _ = fs::remove_dir_all(&d);
        }
    }

    #[test]
    fn bad_cover_file_is_rejected_and_file_untouched() {
        if !have_ffmpeg() { return; }
        let d = scratch("badcover");
        let p = song(&d, "a.mp3");
        let before = fs::read(&p).unwrap();
        let txt = d.join("notes.txt");
        fs::write(&txt, b"not a picture").unwrap();
        let mut e = edit_for(&p);
        e.title = "Should Not Be Saved".into();
        e.cover_action = "replace".into();
        e.cover_path = Some(txt.to_string_lossy().to_string());
        let err = write_tags(&e).unwrap_err();
        assert!(err.contains("JPEG or PNG"), "{err}");
        assert_eq!(before, fs::read(&p).unwrap(), "file must be byte-identical after a rejected edit");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn unchanged_form_does_not_rewrite_full_date() {
        if !have_ffmpeg() { return; }
        let d = scratch("date");
        let p = d.join("x.flac");
        ff(&["-f", "lavfi", "-i", "sine=frequency=300:duration=3", "-metadata", "date=2020-05-17", "-metadata", "title=T", p.to_str().unwrap()]);
        let mut e = edit_for(&p);
        e.title = "T2".into();
        write_tags(&e).unwrap();
        let t = lofty::read_from_path(&p).unwrap();
        let date = t.primary_tag().unwrap().date().unwrap();
        assert_eq!((date.year, date.month, date.day), (2020, Some(5), Some(17)));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn cover_preview_accepts_pictures_only() {
        if !have_ffmpeg() { return; }
        let d = scratch("preview");
        let jpg = cover(&d, "c.jpg", 300, false);
        assert!(cover_preview(&jpg).unwrap().starts_with("data:image/jpeg;base64,"));
        let txt = d.join("x.txt");
        fs::write(&txt, b"hello").unwrap();
        assert!(cover_preview(&txt).is_err());
        assert!(cover_preview(&d.join("missing.png")).is_err());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn delete_goes_to_trash_and_refuses_non_audio() {
        let d = scratch("trash");
        let p = d.join("gone.mp3");
        fs::write(&p, b"x").unwrap();
        let other = d.join("keep.txt");
        fs::write(&other, b"x").unwrap();
        assert!(delete_to_trash(&other).is_err());
        assert!(other.exists());
        match delete_to_trash(&p) {
            Ok(()) => assert!(!p.exists()),
            // some CI sandboxes have no trash folder; the refusal logic above is what matters there
            Err(e) => eprintln!("trash not available here: {e}"),
        }
        assert!(delete_to_trash(&d.join("missing.mp3")).is_err());
        let _ = fs::remove_dir_all(&d);
    }
}
