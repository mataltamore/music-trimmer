# Music Trimmer

A small Windows desktop app (Tauri 2, plain HTML/CSS/JS, Rust) to trim songs and add fades.
Open a folder, right-click a song, and a panel opens on the right where you can listen,
choose the part to keep, add a fade, and save an **edited copy**.

* The original file is never touched.
* The copy sits in the same folder and is named `Song (edited).mp3`, then `Song (edited 2).mp3`, and so on.
  Editing an edited copy continues the numbering, so you never get `Song (edited) (edited)`.
* Tags are kept (title, artist, album, year, track, lyrics ...). So is the cover picture
  for mp3, m4a, flac and opus/ogg.
* Works with mp3, opus, ogg, m4a/aac, flac, wav, wma, aiff, mka.

## What you need on Windows 11

1. **ffmpeg and ffprobe on PATH** (you already have this). Test: `ffmpeg -version` and `ffprobe -version` in a new terminal.
2. **Rust**: https://rustup.rs (choose the default MSVC toolchain).
3. **Microsoft C++ Build Tools** ("Desktop development with C++"), needed by Rust on Windows.
4. **Node.js** (LTS), only used to run the Tauri command line tool.
5. WebView2 is already part of Windows 11.

## Run it

```powershell
cd music-trimmer
npm install
npm run dev        # opens the app; the first build takes a few minutes
npm run build      # makes an installer in src-tauri\target\release\bundle
```

## How to use it

1. **Open folder**. Tick "Include subfolders" if your music is in nested folders.
2. **Right-click a song** (or double-click). The panel opens on the right.
3. Drag the two pink handles on the waveform, or type times in the Start and End boxes.
   Click the waveform to move the playhead, then use **Use playhead** to set Start or End exactly where you hear it.
4. Set **Fade in** / **Fade out** (seconds) and the **Shape**. The bars in the waveform shrink to show the fade.
5. **Preview cut** plays only the kept part with the fades applied. **Preview ending** plays the last seconds.
6. **Save edited copy**. The result box offers "Show in folder" and "Edit this copy".

Space plays/pauses, Esc closes the panel.

## Lossless cut vs. fades

* **Fades** need the audio to be re-encoded. The app re-encodes with the same codec and about the same bitrate as the original.
  (Any re-encode of mp3/opus/aac is lossy by a small amount.)
* **Lossless cut** copies the audio untouched, so quality is identical and it is very fast. It cannot do fades,
  and cut points snap to the nearest audio frame (a few tens of milliseconds).

## How it works

* `src-tauri/src/audio.rs` builds the ffmpeg command. The key parts: `-map_metadata 0` (copy tags),
  `-map 0:v:0` (copy cover, mp3/m4a/flac), `afade` filters for fades, `-n` (never overwrite a file).
  Opus/ogg covers are stored as a `METADATA_BLOCK_PICTURE` tag, which ffmpeg's Ogg muxer will not take as a picture stream,
  so the app writes the tags and picture through a temporary ffmetadata file instead.
* `src-tauri/src/lib.rs` exposes the commands to the page. ffmpeg runs on a background thread so the window never freezes.
* The player streams files through Tauri's asset protocol, limited to the folder you opened.
* `src/` is the whole frontend (no build step, no framework).

## Tests

`cargo test` inside `src-tauri` runs the ffmpeg tests: for mp3, opus, m4a and flac it cuts a tagged file with a cover
picture and checks the copy's length, tags and cover, and that the original is byte-identical afterwards.
