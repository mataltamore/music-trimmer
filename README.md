# Music Trimmer

A small Windows desktop app (Tauri 2, plain HTML/CSS/JS, Rust) to browse your music, edit tags,
trim songs, add fades and delete songs. Everything can be done with the keyboard.

- **Browse**: open a folder and see cover, file name, title, artist, album, time, track, type and size.
- **Right-click a song** for: Trim and fade, Edit tags, Show in folder, Delete.
- **Trim and fade** opens a panel where you listen, choose the part to keep and add a fade. The panel sits on the
  right, or **under the song list** (button _Dock at bottom_) so the waveform is as wide as the window.
  It saves an **edited copy** (`Song (edited).mp3`, then `Song (edited 2).mp3` ...). The original is never touched.
  Tags and cover are copied into the copy.
- **Edit tags** opens a window with all the tags and the cover, with Save tags and Cancel. This one changes the song itself
  (that is what editing tags means). While writing, the app keeps a temporary safety copy and puts the file back if anything fails.
- **Delete** moves the song to the **Recycle Bin** after asking. You can restore it from there.
- **File** (the normal Windows menu bar) has Open folder, Quick change, Reload source folder, Open developer tools, Keyboard shortcuts, Show settings file and Exit.
  Your choices are remembered in `settings.json`, inside the `Music Trimmer Config` folder.

## What you need on Windows 11

1. **ffmpeg and ffprobe on PATH** (you already have this). Test: `ffmpeg -version` in a new terminal.
2. **Rust**: https://rustup.rs (default MSVC toolchain).
3. **Microsoft C++ Build Tools** ("Desktop development with C++").
4. **Node.js** (LTS), only used to run the Tauri command line tool.
5. WebView2 is already part of Windows 11.

## Run it

```powershell
cd music-trimmer
npm install
npm run dev        # opens the app; the first build takes a few minutes
npm run build:exe  # makes the single program: src-tauri\target\release\Music Trimmer.exe
npm run build      # makes the exe plus installers in src-tauri\target\release\bundle
```

The program is called **Music Trimmer.exe**. It does not need to be installed: put it anywhere and run it.

## File menu, source and settings

- **File > Open folder** (Ctrl+O): choose the folder to show. It becomes your source.
- **File > Quick change** (Ctrl+Shift+O): the folders you used before. Pick one (or press its number). Delete removes it from the list. Browse adds a new one.
- **File > Reload source folder** (F5 or Ctrl+R): lists the folder again and re-reads every tag, for when files changed outside the app.
- **File > Open developer tools** (F12): opens the developer tools of the window, to inspect the page.
- The last source opens by itself next time. If the folder is gone (a USB drive that is not plugged in), you get a message
  and the choice is kept, not thrown away.
- Also remembered: Include subfolders, the column you sorted by, the collapsed columns, where the panel is docked,
  whether the Start and end and Fades sections are open, and your fade settings (fade in, fade out, shape).
- The file is `%APPDATA%\Music Trimmer Config\settings.json`. **File > Show settings file** takes you there.
  Settings from the old folders (`music-trimmer` and `com.musictrimmer.app`) are copied over the first time.
  You can edit the file by hand. If it is damaged, the app keeps it as `settings.json.bak` and starts with defaults.

## The song list and the panel

- Click the **name** of Title, Artist, Album, Time, Track, Type or Size to **collapse** that column to a 12 px strip (click the strip to expand it again). Columns before it stay where they are; the ones after it move left. The sort button of Type is Alt+7, and Alt+Shift+7 collapses it.
  The small arrow button next to the name **sorts** by that column. Time, Track and Size start collapsed; click their name to show them. Each sort button goes ascending, then descending, then back to no sorting (which means by file name). File name and Type sort when you click their name.
- Rows are compact so more songs fit on screen.
- Drag the edge of the panel that faces the song list to **resize** it (the width at the right, the height at the bottom). With the edge focused, the arrow keys do the same (Shift for bigger steps), and a double-click resets it. The size is remembered.
- In the panel, the cover is shown as a square on the left of the tags, with the **Edit tags** and **Show in folder** buttons under them (Show in folder selects the original song in Explorer).
  The buttons Play, Preview only ending, Preview full cut and Back to start have an icon each; at the bottom they are four equal squares as tall as the info block, at the right they are two rows of two.
  **Start and end** and **Fades** (with the lossless cut checkbox) are two folded sections; each shows a one-line summary
  while closed, and stays open or closed the way you leave it.
- In every window the confirming button is on the right (Save tags, Delete, Browse) and Cancel or Close is on the left.

## Keyboard

Every option has a key. The underlined letter is the key: **Alt + that letter**. **F1** shows the full list.

| Where      | Keys                                                                                                                                                                                                                                                                                                                                                                 |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Everywhere | Alt+F File menu, Ctrl+O open folder, Ctrl+Shift+O change source, F5 or Ctrl+R reload, F12 developer tools, F1 shortcut list, Alt+R or Ctrl+F filter (Esc clears), Alt+U subfolders, Alt+1 to Alt+8 sort by column, Alt+Shift+2 to 8 collapse or expand a tag column                                                                                                  |
| Song list  | Up/Down/Home/End/PageUp/PageDown move, Enter trim and fade, F2 edit tags, Delete delete, Menu key or Shift+F10 song menu                                                                                                                                                                                                                                             |
| Trim panel | Space or Alt+P play, Alt+C preview full cut, Alt+E preview only ending, Alt+K dock bottom or right, Alt+B back to start, Alt+A Start and end section, Alt+D Fades section, Alt+S start, Alt+N end, [ and ] set start/end at the playhead, Alt+I fade in, Alt+O fade out, Alt+H shape, Alt+L lossless, Ctrl+S or Alt+V save copy, Alt+T edit tags, Esc or Alt+X close |
| Edit tags  | Alt+T title, A artist, R album artist, B album, Y year, K track, O track total, D disc, F disc total, G genre, M comment, H change cover, V remove cover, Enter or Alt+S save, Esc or Alt+C cancel                                                                                                                                                                   |
| Menus      | press the underlined letter, or arrows and Enter, Esc closes                                                                                                                                                                                                                                                                                                         |

The only controls without an underlined letter are the round close button of the panel (Alt+X) and the column name buttons (Alt+Shift+2 to 8). Both show their key in the tooltip.

## Tags, covers and lossless cuts

- Tags are read with the `lofty` library (no program is started per song, so big folders load fast).
  The list appears at once and the tag columns and covers fill in as they are read.
- Covers work for mp3, m4a, flac and opus/ogg. Small thumbnails are made only for the list.
- If a field has several values (two artists) and you do not change it, it is left exactly as it was.
- **Fades** re-encode the audio with the same codec and about the same bitrate as the original.
  **Lossless cut** copies the audio untouched (no fades; cut points snap to the nearest audio frame).

## How it is built

- `src-tauri/src/audio.rs`: ffmpeg commands for trimming (`afade`, `-map_metadata 0`, cover handling, `-n` never overwrites).
- `src-tauri/src/meta.rs`: reading and writing tags, thumbnails, Recycle Bin delete.
- `src-tauri/src/settings.rs`: `settings.json` (written to a temp file and renamed, so it is never half-written).
  The folder name (`Music Trimmer Config`) is set in `settings_file` in `lib.rs`; the exe name is `mainBinaryName` in `tauri.conf.json`.
- `src-tauri/src/lib.rs`: the commands the page calls. Slow work runs on background threads so the window never freezes.
- `src/`: `main.js` (app), `ui.js` (menus, dialogs, access keys), `util.js`, `index.html`, `style.css`. No build step.

## Tests

`cargo test` in `src-tauri` runs 22 tests with real files: cutting with fades for mp3/opus/m4a/flac keeps length, tags and
cover and leaves the original byte-identical; tag edits change only the edited fields and keep the audio decodable; cover
replace/remove; rejected edits leave the file untouched; Recycle Bin delete; settings repair.
(They need ffmpeg on PATH and skip themselves if it is missing.)

## Code style

Prettier formats the project. Run `npm install` once, then:

```powershell
npm run format          # rewrite the files
npm run format:check    # only check
```

The settings are in `.prettierrc.json`.
