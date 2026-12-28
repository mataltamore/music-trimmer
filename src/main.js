import {
  $,
  h,
  clamp,
  fmtTime,
  fmtDuration,
  fmtSize,
  fmtTrack,
  parseTime,
  fileName,
} from "./util.js";
import {
  openMenu,
  closeMenu,
  isMenuOpen,
  showDialog,
  openDialogEl,
  installAccessKeys,
  annotateKeys,
  isTextEntry,
} from "./ui.js";

// ---------------------------------------------------------------------------
// Tauri bridge (window.__TAURI__ exists because withGlobalTauri is on)
// ---------------------------------------------------------------------------
const tauri = window.__TAURI__;
const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
const fileUrl = (path) => tauri.core.convertFileSrc(path);

const EDITED_RE = /\s\(edited(?: (\d+))?\)$/;
// Codecs the backend can re-encode (needed for fades). Keep in sync with encoder_for() in audio.rs.
const REENCODABLE = new Set(["mp3", "opus", "vorbis", "aac", "wmav2", "wmav1", "flac", "alac"]);
const canReencode = (codec) => REENCODABLE.has(codec) || codec.startsWith("pcm_");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  dir: null,
  tracks: [], // { name, relDir, path, ext, size, modified, meta }
  sort: { key: "name", dir: 1 },
  filter: "",
  selected: null, // path
  editing: null, // { path, track, info, start, end, peaks, loadToken }
  metaToken: 0,
};
/** Mirrors settings.json (see settings.rs). */
let settings = {
  sourceFolder: null,
  recentFolders: [],
  includeSubfolders: false,
  sortKey: "name",
  sortDir: 1,
  fadeIn: 0,
  fadeOut: 2,
  curve: "qsin",
  collapsedColumns: ["duration", "track", "size"],
  panelDock: "right",
  controlsOpen: false,
  panelWidth: 420,
  panelHeight: 0,
  fadesOpen: false,
};
/** path -> { size, modified, meta }: tags are only re-read when a file changed. */
const metaCache = new Map();

const audio = $("audio");
let previewing = null; // { start, end } while "Preview cut" / "Preview ending" runs
let rafId = 0;

const trackByPath = (p) => state.tracks.find((t) => t.path === p);

// ---------------------------------------------------------------------------
// Status + banner + settings persistence
// ---------------------------------------------------------------------------
const setStatus = (text) => {
  $("status").textContent = text;
};
function showBanner(text) {
  $("banner").textContent = text;
  $("banner").hidden = false;
}
const hideBanner = () => {
  $("banner").hidden = true;
};

let saveTimer = 0;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    invoke("save_settings", { settings }).catch((e) =>
      setStatus(`Could not save your settings: ${e}`)
    );
  }, 250);
}

function rememberFolder(dir) {
  settings.sourceFolder = dir;
  settings.recentFolders = [dir, ...settings.recentFolders.filter((f) => f !== dir)].slice(0, 8);
  persist();
}

// ---------------------------------------------------------------------------
// Folder + song list
// ---------------------------------------------------------------------------
async function chooseFolder() {
  try {
    const picked = await tauri.dialog.open({
      directory: true,
      multiple: false,
      title: "Choose your music folder",
    });
    if (picked) return await loadFolder(picked, { remember: true });
  } catch (e) {
    setStatus(`Could not open the folder picker: ${e}`);
  }
  return false;
}

function attachMeta(tracks) {
  for (const t of tracks) {
    const c = metaCache.get(t.path);
    t.meta = c && c.size === t.size && c.modified === t.modified ? c.meta : null;
  }
}

async function listFolder(dir) {
  const tracks = await invoke("list_audio", { dir, recursive: settings.includeSubfolders });
  attachMeta(tracks);
  return tracks;
}

/** File > Reload source folder: lists the folder again and re-reads every tag. */
async function reloadFolder() {
  const dir = state.dir || settings.sourceFolder;
  if (!dir) return setStatus("There is no folder to reload yet. Use File > Open folder.");
  for (const t of state.tracks) metaCache.delete(t.path);
  if (!(await loadFolder(dir, { keepPanel: true }))) {
    showBanner(
      `The folder \u201c${dir}\u201d could not be read. Check that it still exists and the drive is connected.`
    );
  }
}

async function loadFolder(dir, { keepPanel = false, remember = false } = {}) {
  setStatus("Reading folder...");
  let tracks;
  try {
    tracks = await listFolder(dir);
  } catch (e) {
    setStatus(`Could not read the folder: ${e}`);
    return false;
  }
  hideBanner();
  state.dir = dir;
  state.tracks = tracks;
  if (keepPanel && state.editing) {
    const same = trackByPath(state.editing.path);
    if (same) state.editing.track = same;
    else closePanel(); // the song is gone from the folder
  }
  if (remember) rememberFolder(dir);
  const label = $("dirLabel");
  label.replaceChildren(h("bdi", {}, dir));
  label.title = dir;
  $("filter").disabled = false;
  if (!keepPanel) closePanel();
  renderList();
  loadMetas();
  return true;
}

/** Re-lists the current folder (after saving a copy). Cached tags are reused. */
async function refreshList(freshPath = null) {
  state.tracks = await listFolder(state.dir);
  if (state.editing) state.editing.track = trackByPath(state.editing.path) || state.editing.track;
  renderList({ freshPath });
  loadMetas();
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const SORT_VALUE = {
  title: (t) => t.meta?.title || "",
  artist: (t) => t.meta?.artist || "",
  album: (t) => t.meta?.album || "",
  duration: (t) => t.meta?.duration || 0,
  track: (t) => t.meta?.track ?? null,
  ext: (t) => t.ext,
  size: (t) => t.size,
};
const META_SORT_KEYS = new Set(["title", "artist", "album", "duration", "track"]);

function compareTracks(a, b) {
  const { key, dir } = state.sort;
  const byName = () => collator.compare(a.relDir, b.relDir) || collator.compare(a.name, b.name);
  if (key === "name") return byName() * dir;
  const va = SORT_VALUE[key](a),
    vb = SORT_VALUE[key](b);
  const ea = va === "" || va == null || va === 0,
    eb = vb === "" || vb == null || vb === 0;
  if (ea && eb) return byName();
  if (ea) return 1; // songs without a value always go last
  if (eb) return -1;
  const r = typeof va === "number" ? va - vb : collator.compare(va, vb);
  return (r || byName()) * (r ? dir : 1);
}

function visibleTracks() {
  const q = state.filter.trim().toLowerCase();
  let list = state.tracks;
  if (q) {
    list = list.filter((t) =>
      [t.relDir, t.name, t.meta?.title, t.meta?.artist, t.meta?.album].some(
        (s) => s && s.toLowerCase().includes(q)
      )
    );
  }
  return [...list].sort(compareTracks);
}

function rowCells(t) {
  const m = t.meta && !t.meta.error ? t.meta : null;
  const edited = EDITED_RE.test(t.name.replace(/\.[^.]+$/, ""));
  const cover = m?.cover
    ? h("img", { class: "thumb", src: m.cover, alt: "", width: "26", height: "26" })
    : h("span", { class: "thumb no-cover", "aria-hidden": "true" });
  const text = (v) => h("td", { title: v || false }, v || "");
  return [
    h("td", { class: "cell-cover" }, cover),
    h(
      "td",
      { title: t.path },
      t.relDir ? h("span", { class: "dirpart" }, t.relDir + "\\") : null,
      t.name,
      edited ? h("span", { class: "badge" }, "edited") : null
    ),
    t.meta?.error
      ? h("td", { class: "unreadable", title: t.meta.error }, "Tags unreadable")
      : text(m?.title),
    text(m?.artist),
    text(m?.album),
    h("td", { class: "muted num" }, m ? fmtDuration(m.duration) : ""),
    h("td", { class: "muted num" }, fmtTrack(m)),
    h("td", { class: "muted" }, t.ext),
    h("td", { class: "muted num" }, fmtSize(t.size)),
    h("td", { class: "cell-fill", "aria-hidden": "true" }), // takes the free width at the right
  ];
}

function makeRow(t) {
  const tr = h(
    "tr",
    { "data-path": t.path, tabindex: "-1", "aria-selected": String(t.path === state.selected) },
    rowCells(t)
  );
  if (t.path === state.selected) tr.classList.add("selected");
  if (state.editing && t.path === state.editing.path) tr.classList.add("editing");
  return tr;
}

const rowEl = (path) => [...$("rows").children].find((tr) => tr.dataset.path === path) || null;

function updateRow(t) {
  const tr = rowEl(t.path);
  if (tr) tr.replaceChildren(...rowCells(t));
}

function renderList({ freshPath = null } = {}) {
  const rowsEl = $("rows");
  const hadFocus = rowsEl.contains(document.activeElement);
  const tracks = visibleTracks();
  const noFolder = state.dir === null;
  const noMusic = !noFolder && state.tracks.length === 0;

  $("empty").hidden = !(noFolder || noMusic);
  $("table").hidden = noFolder || noMusic;
  if (noMusic) {
    $("emptyTitle").textContent = "No music found here";
  }

  rowsEl.replaceChildren();
  for (const t of tracks) {
    const tr = makeRow(t);
    if (t.path === freshPath) tr.classList.add("fresh");
    rowsEl.append(tr);
  }
  if (!rowsEl.querySelector(".selected")) state.selected = null;
  fixTabStop();

  for (const th of document.querySelectorAll("th[data-sort]")) {
    const key = th.dataset.sort;
    const now =
      key === state.sort.key ? (state.sort.dir === 1 ? "ascending" : "descending") : "none";
    th.setAttribute("aria-sort", now);
    const btn = th.querySelector(".sort-btn, .sort-head");
    const what = (btn.dataset.what ||= btn.dataset.tip.replace(/^Sort by /, ""));
    btn.dataset.tip =
      key === "name"
        ? `Sort by ${what} (${now === "ascending" ? "now A to Z, click for Z to A" : "now Z to A, click for A to Z"})`
        : now === "none"
          ? `Sort by ${what}, ascending`
          : now === "ascending"
            ? `Sorted by ${what}, ascending. Click for descending`
            : `Sorted by ${what}, descending. Click to stop sorting`;
    annotateKeys(th);
  }
  if (!noFolder) {
    const total = state.tracks.length;
    setStatus(`${tracks.length}${tracks.length !== total ? " of " + total : ""} songs`);
  }
  if (freshPath) rowsEl.querySelector(".fresh")?.scrollIntoView({ block: "nearest" });
  if (hadFocus) (rowEl(state.selected) || rowsEl.firstElementChild)?.focus();
}

/** Exactly one row is reachable with Tab; arrow keys move between rows. */
function fixTabStop() {
  const rows = [...$("rows").children];
  const target = rows.find((r) => r.dataset.path === state.selected) || rows[0];
  for (const r of rows) r.tabIndex = r === target ? 0 : -1;
}

function selectRow(path, { focus = false } = {}) {
  state.selected = path;
  for (const tr of $("rows").children) {
    const on = tr.dataset.path === path;
    tr.classList.toggle("selected", on);
    tr.setAttribute("aria-selected", String(on));
  }
  fixTabStop();
  const tr = rowEl(path);
  if (tr && focus) {
    tr.focus();
    tr.scrollIntoView({ block: "nearest" });
  }
}

function markEditingRow() {
  const p = state.editing?.path;
  for (const tr of $("rows").children) tr.classList.toggle("editing", tr.dataset.path === p);
}

// --- reading tags in the background so the list shows up straight away ---
const META_BATCH = 24;
async function loadMetas() {
  const token = ++state.metaToken;
  const order = new Map(visibleTracks().map((t, i) => [t.path, i]));
  const todo = state.tracks
    .filter((t) => !t.meta)
    .sort((a, b) => (order.get(a.path) ?? 1e9) - (order.get(b.path) ?? 1e9));
  if (!todo.length) return afterMetas(token);
  let done = 0;
  for (let i = 0; i < todo.length; i += META_BATCH) {
    const batch = todo.slice(i, i + META_BATCH);
    let metas = [];
    try {
      metas = await invoke("read_meta", { paths: batch.map((t) => t.path) });
    } catch (e) {
      metas = batch.map((t) => ({ path: t.path, error: String(e) }));
    }
    if (token !== state.metaToken) return; // another folder was opened meanwhile
    batch.forEach((t, j) => {
      t.meta = metas[j] || { path: t.path, error: "No answer from the reader." };
      metaCache.set(t.path, { size: t.size, modified: t.modified, meta: t.meta });
      updateRow(t);
      if (state.editing?.path === t.path) renderPanelTags();
    });
    done += batch.length;
    setStatus(`Reading tags ${done} of ${todo.length}...`);
  }
  afterMetas(token);
}

function afterMetas(token) {
  if (token !== state.metaToken) return;
  // Sorting and filtering by a tag only becomes correct once all tags are in.
  if (META_SORT_KEYS.has(state.sort.key) || state.filter.trim()) renderList();
  else setStatus(`${visibleTracks().length} songs`);
}

// --- keyboard on the list ---
$("rows").addEventListener("keydown", (ev) => {
  const tr = ev.target.closest?.("tr");
  if (!tr || ev.target !== tr) return;
  const rows = [...$("rows").children];
  const i = rows.indexOf(tr);
  const move = (n) => {
    const to = rows[clamp(n, 0, rows.length - 1)];
    if (to) selectRow(to.dataset.path, { focus: true });
  };
  const track = trackByPath(tr.dataset.path);
  switch (ev.key) {
    case "ArrowDown":
      ev.preventDefault();
      move(i + 1);
      break;
    case "ArrowUp":
      ev.preventDefault();
      move(i - 1);
      break;
    case "Home":
      ev.preventDefault();
      move(0);
      break;
    case "End":
      ev.preventDefault();
      move(rows.length - 1);
      break;
    case "PageDown":
      ev.preventDefault();
      move(i + 10);
      break;
    case "PageUp":
      ev.preventDefault();
      move(i - 10);
      break;
    case "Enter":
      ev.preventDefault();
      if (track) openEditor(track);
      break;
    case "F2":
      ev.preventDefault();
      if (track) openTagEditor(track);
      break;
    case "Delete":
      ev.preventDefault();
      if (track) askDelete(track);
      break;
    case "ContextMenu":
      ev.preventDefault();
      if (track) openRowMenuAtRow(track, tr);
      break;
    case "F10":
      if (ev.shiftKey && track) {
        ev.preventDefault();
        openRowMenuAtRow(track, tr);
      }
      break;
  }
});
$("rows").addEventListener("click", (ev) => {
  const tr = ev.target.closest("tr");
  if (tr) selectRow(tr.dataset.path);
});
$("rows").addEventListener("dblclick", (ev) => {
  const tr = ev.target.closest("tr");
  const t = tr && trackByPath(tr.dataset.path);
  if (t) openEditor(t);
});
$("rows").addEventListener("contextmenu", (ev) => {
  const tr = ev.target.closest("tr");
  const t = tr && trackByPath(tr.dataset.path);
  if (!t) return;
  ev.preventDefault();
  selectRow(t.path);
  if (ev.clientX === 0 && ev.clientY === 0) openRowMenuAtRow(t, tr);
  else openRowMenu(t, ev.clientX, ev.clientY, tr);
});

// ---------------------------------------------------------------------------
// Menus
// ---------------------------------------------------------------------------
function openRowMenu(track, x, y, returnTo) {
  openMenu({
    x,
    y,
    returnTo,
    label: "Song actions",
    items: [
      { label: "&Trim and fade\u2026", hint: "Enter", run: () => openEditor(track) },
      { label: "&Edit tags\u2026", hint: "F2", run: () => openTagEditor(track) },
      {
        label: "&Show in folder",
        run: () =>
          invoke("reveal_in_folder", { path: track.path }).catch((e) => setStatus(String(e))),
      },
      { separator: true },
      { label: "&Delete\u2026", hint: "Delete", run: () => askDelete(track) },
    ],
  });
}
function openRowMenuAtRow(track, tr) {
  const r = tr.getBoundingClientRect();
  openRowMenu(track, r.left + 64, r.bottom - 6, tr);
}

/** The native File menu (built in lib.rs) tells the page which item was chosen. */
function handleMenuAction(id) {
  if (openDialogEl()) return;
  closeMenu({ restoreFocus: false });
  switch (id) {
    case "open_folder":
      return void chooseFolder();
    case "change_source":
      return void openSourceDialog();
    case "reload_folder":
      return void reloadFolder();
    case "shortcuts":
      return openHelp();
    case "settings_file":
      return void showSettingsFile();
  }
}

async function showSettingsFile() {
  try {
    await invoke("save_settings", { settings }); // make sure the file exists before pointing at it
    await invoke("reveal_in_folder", { path: await invoke("settings_path") });
  } catch (e) {
    setStatus(`Could not show the settings file: ${e}`);
  }
}

// ---------------------------------------------------------------------------
// Edit tags window
// ---------------------------------------------------------------------------
let tagCtx = null; // { track, coverAction, coverPath, cover }

const TAG_FIELDS = [
  ["tTitle", "title"],
  ["tArtist", "artist"],
  ["tAlbumArtist", "albumArtist"],
  ["tAlbum", "album"],
  ["tGenre", "genre"],
  ["tComment", "comment"],
];
const TAG_NUMBERS = [
  ["tYear", "year", "Year", 1, 9999],
  ["tTrack", "track", "Track", 0, 9999],
  ["tTrackTotal", "trackTotal", "Track total", 0, 9999],
  ["tDisc", "disc", "Disc", 0, 999],
  ["tDiscTotal", "discTotal", "Disc total", 0, 999],
];

function renderTagCover() {
  const box = $("tagCover");
  const c = tagCtx;
  box.replaceChildren();
  let note;
  if (c.coverAction === "remove") {
    box.textContent = "No cover";
    note = "Will be removed";
  } else if (c.coverAction === "replace") {
    if (c.cover) box.append(h("img", { src: c.cover, alt: "" }));
    else box.textContent = "New cover";
    note = fileName(c.coverPath);
  } else if (c.cover) {
    box.append(h("img", { src: c.cover, alt: "" }));
    note = "";
  } else if (c.hasCover) {
    box.textContent = "Cover";
    note = "No preview";
  } else {
    box.textContent = "No cover";
    note = "";
  }
  $("tagCoverNote").textContent = note;
  $("coverRemove").disabled =
    c.coverAction === "remove" || (!c.hasCover && c.coverAction !== "replace");
}

async function openTagEditor(track) {
  let m = track.meta;
  if (!m || m.error) {
    try {
      [m] = await invoke("read_meta", { paths: [track.path] });
    } catch (e) {
      return setStatus(`Could not read the tags: ${e}`);
    }
    track.meta = m;
  }
  if (!m || m.error)
    return setStatus(`Cannot read the tags of ${track.name}: ${m?.error || "unknown error"}`);

  tagCtx = { track, coverAction: "keep", coverPath: null, cover: m.cover, hasCover: m.hasCover };
  $("tagsFile").textContent = track.name;
  for (const [id, key] of TAG_FIELDS) $(id).value = m[key] ?? "";
  for (const [id, key] of TAG_NUMBERS) {
    $(id).value = m[key] ?? "";
    $(id).classList.remove("bad");
  }
  $("tagsError").hidden = true;
  $("tagsSave").disabled = false;
  renderTagCover();
  const closed = showDialog($("tagsDlg"));
  $("tTitle").focus(); // after showModal, which would otherwise focus the first button
  await closed;
}

function readTagForm() {
  const edit = {
    path: tagCtx.track.path,
    coverAction: tagCtx.coverAction,
    coverPath: tagCtx.coverPath,
  };
  for (const [id, key] of TAG_FIELDS) edit[key] = $(id).value.trim();
  for (const [id, key, label, min, max] of TAG_NUMBERS) {
    const el = $(id);
    el.classList.remove("bad");
    const raw = el.value.trim();
    if (raw === "") {
      edit[key] = null;
      continue;
    }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      el.classList.add("bad");
      return { error: `${label} must be a whole number from ${min} to ${max}.`, field: el };
    }
    edit[key] = n;
  }
  return { edit };
}

function tagError(text, field) {
  const box = $("tagsError");
  box.textContent = text;
  box.hidden = false;
  field?.focus();
}

$("tagsForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (!tagCtx || $("tagsSave").disabled) return;
  const { edit, error, field } = readTagForm();
  if (error) return tagError(error, field);
  $("tagsError").hidden = true;
  $("tagsSave").disabled = true;
  const { track } = tagCtx;
  const wasLoaded = releaseAudio(track.path); // Windows will not rewrite a file that is playing
  try {
    const meta = await invoke("write_tags", { edit });
    track.meta = meta;
    metaCache.set(track.path, { size: track.size, modified: track.modified, meta });
    // the file changed on disk, so its size and date changed too
    const fresh = (
      await invoke("list_audio", { dir: state.dir, recursive: settings.includeSubfolders })
    ).find((x) => x.path === track.path);
    if (fresh) {
      Object.assign(track, { size: fresh.size, modified: fresh.modified });
      metaCache.set(track.path, { size: fresh.size, modified: fresh.modified, meta });
    }
    updateRow(track);
    if (state.editing?.path === track.path) renderPanelTags();
    setStatus(`Saved the tags of ${track.name}`);
    $("tagsDlg").close("saved");
    if (META_SORT_KEYS.has(state.sort.key)) renderList();
  } catch (e) {
    $("tagsSave").disabled = false;
    tagError(String(e));
  } finally {
    if (wasLoaded) restoreAudio(track.path);
  }
});
$("tagsCancel").addEventListener("click", () => $("tagsDlg").close("cancel"));

$("coverChange").addEventListener("click", async () => {
  try {
    const picked = await tauri.dialog.open({
      multiple: false,
      title: "Choose a cover picture",
      filters: [{ name: "Pictures", extensions: ["jpg", "jpeg", "png"] }],
    });
    if (!picked) return;
    const preview = await invoke("preview_cover", { path: picked });
    tagCtx.coverAction = "replace";
    tagCtx.coverPath = picked;
    tagCtx.cover = preview;
    $("tagsError").hidden = true;
    renderTagCover();
  } catch (e) {
    tagError(String(e));
  }
});
$("coverRemove").addEventListener("click", () => {
  tagCtx.coverAction = "remove";
  tagCtx.coverPath = null;
  tagCtx.cover = null;
  renderTagCover();
  $("tTitle").focus();
});

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------
let deleteCtx = null;

async function askDelete(track) {
  deleteCtx = { track };
  $("confirmName").textContent = track.name;
  $("confirmError").hidden = true;
  $("confirmOk").disabled = false;
  const result = await showDialog($("confirmDlg"));
  if (result === "deleted") afterDelete(track);
  deleteCtx = null;
}

$("confirmCancel").addEventListener("click", () => $("confirmDlg").close("cancel"));
$("confirmOk").addEventListener("click", async () => {
  if (!deleteCtx) return;
  const { track } = deleteCtx;
  $("confirmOk").disabled = true;
  const wasLoaded = releaseAudio(track.path); // a playing file cannot be deleted on Windows
  try {
    await invoke("delete_file", { path: track.path });
    $("confirmDlg").close("deleted");
  } catch (e) {
    if (wasLoaded) restoreAudio(track.path);
    $("confirmError").textContent = String(e);
    $("confirmError").hidden = false;
    $("confirmOk").disabled = false;
  }
});

function afterDelete(track) {
  const before = visibleTracks();
  const idx = before.findIndex((t) => t.path === track.path);
  state.tracks = state.tracks.filter((t) => t.path !== track.path);
  metaCache.delete(track.path);
  if (state.editing?.path === track.path) closePanel();
  const next = before.filter((t) => t.path !== track.path);
  const neighbour = next[Math.min(idx, next.length - 1)];
  state.selected = neighbour?.path ?? null;
  renderList();
  if (neighbour) selectRow(neighbour.path, { focus: true });
  else ($("filter").disabled ? $("emptyOpenBtn") : $("filter")).focus();
  setStatus(`Moved ${track.name} to the Recycle Bin`);
}

// ---------------------------------------------------------------------------
// Quick change
// ---------------------------------------------------------------------------
async function openSourceDialog() {
  renderSourceList();
  await showDialog($("sourceDlg"));
}

function renderSourceList() {
  const list = $("sourceList");
  list.replaceChildren();
  const folders = settings.recentFolders;
  $("sourceEmpty").hidden = folders.length > 0;
  folders.forEach((f, i) => {
    const current = f === state.dir;
    const pick = h(
      "button",
      {
        class: "source-item",
        type: "button",
        "aria-current": current ? "true" : false,
        "data-bare": i < 9 ? String(i + 1) : false,
        "data-tip": f,
      },
      h("span", { class: "num" }, i < 9 ? `${i + 1}` : ""),
      h("span", { class: "path" }, f),
      current ? h("span", { class: "now" }, "open now") : null
    );
    pick.addEventListener("click", async () => {
      $("sourceDlg").close("picked");
      if (!(await loadFolder(f, { remember: true }))) {
        showBanner(
          `The folder \u201c${f}\u201d could not be opened. Check that it still exists and the drive is connected.`
        );
      }
    });
    pick.addEventListener("keydown", (ev) => {
      if (ev.key === "Delete") {
        ev.preventDefault();
        removeSource(f);
      }
    });
    const remove = h(
      "button",
      {
        class: "icon-btn",
        type: "button",
        "aria-label": `Remove ${f} from the list`,
        title: "Remove from list (Delete)",
      },
      "\u2715"
    );
    remove.addEventListener("click", () => removeSource(f));
    list.append(h("li", {}, pick, remove));
  });
  annotateKeys(list);
  list.querySelector(".source-item")?.focus();
}

function removeSource(f) {
  settings.recentFolders = settings.recentFolders.filter((x) => x !== f);
  if (settings.sourceFolder === f) settings.sourceFolder = settings.recentFolders[0] ?? null;
  persist();
  renderSourceList();
}

$("sourceClose").addEventListener("click", () => $("sourceDlg").close("close"));
$("sourceBrowse").addEventListener("click", async () => {
  $("sourceDlg").close("browse");
  await chooseFolder();
});

// ---------------------------------------------------------------------------
// Keyboard help
// ---------------------------------------------------------------------------
const SHORTCUTS = [
  [
    "Everywhere",
    [
      ["Alt+F", "Open the File menu (then the underlined letter)"],
      ["Ctrl+O", "Open folder"],
      ["Ctrl+Shift+O", "Quick change: pick one of your recent folders"],
      ["F5 or Ctrl+R", "Reload source folder"],
      ["F12", "Open developer tools"],
      ["Alt+R or Ctrl+F", "Filter the list (Esc clears it)"],
      ["Alt+U", "Include subfolders on or off"],
      [
        "Alt+1 to Alt+8",
        "Sort by file name, title, artist, album, time, track, type, size (again: descending, again: no sorting)",
      ],
      [
        "Alt+Shift+2 to Alt+Shift+8",
        "Collapse or expand the title, artist, album, time, track, type and size columns",
      ],
      ["F1", "Show this list"],
    ],
  ],
  [
    "Song list",
    [
      ["Up, Down, Home, End, Page Up, Page Down", "Move between songs"],
      ["Enter", "Trim and fade"],
      ["F2", "Edit tags"],
      ["Delete", "Delete the song (to the Recycle Bin)"],
      ["Menu key or Shift+F10", "Open the song menu (same as right-click)"],
    ],
  ],
  [
    "Song panel",
    [
      ["Space or Alt+P", "Play or pause"],
      ["Alt+C", "Preview full cut"],
      ["Alt+E", "Preview only ending"],
      ["Alt+K", "Dock the panel at the bottom or at the right"],
      ["Alt+B", "Back to the start of the song"],
      ["Alt+A", "Show or hide Start and end"],
      ["Alt+D", "Show or hide Fades"],
      ["Alt+S", "Start time"],
      ["Alt+N", "End time"],
      ["[ and ]", "Set start or end at the playhead"],
      ["Alt+I", "Fade in"],
      ["Alt+O", "Fade out"],
      ["Alt+H", "Fade shape"],
      ["Alt+L", "Lossless cut on or off"],
      ["Ctrl+S or Alt+V", "Save edited copy"],
      ["Alt+T", "Edit tags"],
      ["Alt+W", "Show the song in its folder"],
      ["Esc or Alt+X", "Close the panel"],
    ],
  ],
  [
    "Edit tags window",
    [
      ["Alt+T, A, R, B, Y", "Title, artist, album artist, album, year"],
      ["Alt+K and Alt+O", "Track number and track total"],
      ["Alt+D and Alt+F", "Disc number and disc total"],
      ["Alt+G and Alt+M", "Genre and comment"],
      ["Alt+H and Alt+V", "Change cover and remove cover"],
      ["Alt+S or Enter", "Save tags"],
      ["Alt+C or Esc", "Cancel"],
    ],
  ],
  [
    "Menus",
    [
      ["Underlined letter", "Choose that item"],
      ["Up, Down, Home, End, Enter", "Move and choose"],
      ["Esc", "Close the menu"],
    ],
  ],
];

function openHelp() {
  const body = $("helpBody");
  body.replaceChildren();
  for (const [title, rows] of SHORTCUTS) {
    body.append(h("h3", {}, title));
    body.append(
      h(
        "dl",
        {},
        rows.flatMap(([k, d]) => [
          h(
            "dt",
            {},
            ...k
              .split(/( or | and | to |, )/)
              .map((p, i) => (i % 2 ? ` ${p.trim()} `.replace(/^ ,/, ",") : h("kbd", {}, p)))
          ),
          h("dd", {}, d),
        ])
      )
    );
  }
  showDialog($("helpDlg"));
}
$("helpClose").addEventListener("click", () => $("helpDlg").close("close"));

// ---------------------------------------------------------------------------
// Trim and fade panel
// ---------------------------------------------------------------------------
const num = (input) => {
  const v = Number(input.value);
  return isFinite(v) && v > 0 ? v : 0;
};

function setPlayLabel(playing) {
  $("playBtn").replaceChildren(
    h("span", { class: `ico ico-${playing ? "pause" : "play"}`, "aria-hidden": "true" }),
    h("span", { class: "lbl" }, h("u", {}, "P"), playing ? "ause" : "lay")
  );
}

function releaseAudio(path) {
  if (state.editing?.path !== path) return false;
  stopPlayback();
  audio.removeAttribute("src");
  audio.load();
  return true;
}
function restoreAudio(path) {
  if (state.editing?.path !== path) return;
  audio.src = fileUrl(path);
  audio.load();
}

async function openEditor(track) {
  closeMenu({ restoreFocus: false });
  stopPlayback();
  const token = Symbol("load");
  state.editing = {
    path: track.path,
    track,
    info: null,
    start: 0,
    end: 0,
    peaks: null,
    loadToken: token,
  };
  markEditingRow();
  $("main").classList.add("has-panel");
  $("panel").hidden = false;
  $("pName").textContent = track.name;
  $("pMeta").textContent = "Reading file...";
  $("pTags").replaceChildren();
  $("result").hidden = true;
  $("waveNote").hidden = true;
  setControlsEnabled(false);
  drawWave();

  let info;
  try {
    info = await invoke("probe_audio", { path: track.path });
  } catch (e) {
    if (state.editing?.loadToken !== token) return;
    $("pMeta").textContent = "";
    showResult({ error: String(e) });
    return;
  }
  if (state.editing?.loadToken !== token) return;

  const ed = state.editing;
  ed.info = info;
  ed.start = 0;
  ed.end = info.duration;
  $("pMeta").textContent = [
    track.ext.toUpperCase(),
    fmtDuration(info.duration),
    info.bitrate ? `${Math.round(info.bitrate / 1000)} kbps` : null,
    info.sampleRate ? `${(info.sampleRate / 1000).toFixed(1)} kHz` : null,
    info.channels === 1
      ? "mono"
      : info.channels === 2
        ? "stereo"
        : info.channels
          ? `${info.channels} ch`
          : null,
  ]
    .filter(Boolean)
    .join("  \u00b7  ");

  renderPanelTags();
  const reencodable = canReencode(info.codec);
  $("lossless").checked = !reencodable;
  $("lossless").disabled = !reencodable;
  $("fadeIn").value = String(reencodable ? settings.fadeIn : 0);
  $("fadeOut").value = String(reencodable ? settings.fadeOut : 0);
  $("curve").value = settings.curve;
  setControlsEnabled(true);
  $("lossless").disabled = !reencodable;
  syncInputs();
  updateFxState();

  $("tTotal").textContent = fmtTime(info.duration);
  audio.src = fileUrl(track.path);
  audio.load();
  loadWaveform(track, token);
}

function renderPanelTags() {
  const ed = state.editing;
  if (!ed?.info) return;
  const m = trackByPath(ed.path)?.meta;
  const t = ed.info.tags;
  const useMeta = m && !m.error;
  const rows = useMeta
    ? [
        ["Title", m.title],
        ["Artist", m.artist],
        ["Album", m.album],
        ["Year", m.year],
        ["Track", fmtTrack(m)],
      ]
    : [
        ["Title", t.title],
        ["Artist", t.artist],
        ["Album", t.album],
        ["Year", t.date || t.year],
        ["Track", t.track || t.tracknumber],
      ];
  const cover = useMeta ? m.cover : null;
  const box = $("pCover");
  box.replaceChildren();
  box.classList.toggle("has-cover", !!cover);
  if (cover) box.append(h("img", { src: cover, alt: "" }));
  const dl = $("pTags");
  dl.replaceChildren();
  for (const [k, v] of rows) if (v) dl.append(h("dt", {}, k), h("dd", {}, String(v)));
  if (!dl.children.length) dl.append(h("dd", { class: "none" }, "This file has no tags."));
}

function setControlsEnabled(on) {
  for (const id of [
    "playBtn",
    "previewBtn",
    "previewEndBtn",
    "startBtn",
    "startInput",
    "endInput",
    "startHere",
    "endHere",
    "saveBtn",
    "fadeIn",
    "fadeOut",
    "curve",
    "lossless",
    "editTagsBtn",
  ]) {
    $(id).disabled = !on;
  }
}

function closePanel() {
  const hadFocusInside = $("panel").contains(document.activeElement);
  stopPlayback();
  audio.removeAttribute("src");
  audio.load();
  state.editing = null;
  $("panel").hidden = true;
  $("main").classList.remove("has-panel");
  markEditingRow();
  if (hadFocusInside) (rowEl(state.selected) || $("rows").firstElementChild)?.focus();
}

function updateFxState() {
  const ed = state.editing;
  if (!ed?.info) return;
  const lossless = $("lossless").checked;
  $("fxGroup").disabled = lossless;
  const supported = canReencode(ed.info.codec);
  $("saveHint").textContent = supported
    ? predictName(ed.track)
    : `${predictName(ed.track)} (lossless, no fades for ${ed.info.codec})`;
  const noop =
    ed.start <= 0.0005 &&
    ed.end >= ed.info.duration - 0.0005 &&
    (lossless || (num($("fadeIn")) === 0 && num($("fadeOut")) === 0));
  $("saveBtn").disabled = noop;
  updateSummary();
  drawWave();
}

/** What differs from the default, next to each folded section ("Start and end", "Fades"), so the sections can stay closed. */
function updateSummary() {
  const ed = state.editing;
  if (!ed?.info) {
    $("controlsSummary").textContent = "";
    $("fadesSummary").textContent = "";
    return;
  }
  const short = (t) => fmtTime(t).replace(/\.?0+$/, "");
  const whole = ed.start <= 0.0005 && ed.end >= ed.info.duration - 0.0005;
  $("controlsSummary").textContent = whole ? "" : `${short(ed.start)} to ${short(ed.end)}`;
  const fades = [];
  if (num($("fadeIn")) > 0) fades.push(`in ${num($("fadeIn"))} s`);
  if (num($("fadeOut")) > 0) fades.push(`out ${num($("fadeOut"))} s`);
  $("fadesSummary").textContent = $("lossless").checked ? "lossless" : fades.join(", ");
}

/** Mirrors unique_output_path() in audio.rs so the hint shows the real name in nearly every case. */
function predictName(track) {
  const dot = track.name.lastIndexOf(".");
  const stem = dot > 0 ? track.name.slice(0, dot) : track.name;
  const ext = dot > 0 ? track.name.slice(dot) : "";
  const base = stem.replace(EDITED_RE, "");
  const taken = new Set(
    state.tracks.filter((t) => t.relDir === track.relDir).map((t) => t.name.toLowerCase())
  );
  for (let n = 1; n < 10000; n++) {
    const name = `${base} (${n === 1 ? "edited" : "edited " + n})${ext}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
  return `${base} (edited)${ext}`;
}

// --- start / end ---
const MIN_LEN = 0.1;
function setStart(t) {
  const ed = state.editing;
  ed.start = clamp(t, 0, ed.end - MIN_LEN);
  syncInputs();
  updateFxState();
}
function setEnd(t) {
  const ed = state.editing;
  ed.end = clamp(t, ed.start + MIN_LEN, ed.info.duration);
  syncInputs();
  updateFxState();
}

function syncInputs() {
  const ed = state.editing;
  if (!ed?.info) return;
  $("startInput").value = fmtTime(ed.start);
  $("endInput").value = fmtTime(ed.end);
  $("startInput").classList.remove("bad");
  $("endInput").classList.remove("bad");
  const len = ed.end - ed.start;
  const removed = ed.info.duration - len;
  $("lengthNote").textContent =
    removed < 0.0005
      ? `Length ${fmtTime(len)}`
      : `Length ${fmtTime(len)}, removing ${fmtTime(removed)}`;
}

function bindTimeInput(input, apply) {
  const commit = () => {
    const t = parseTime(input.value);
    if (t === null) return input.classList.add("bad");
    apply(t);
  };
  input.addEventListener("change", commit);
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") commit();
  });
}

// --- waveform ---
const BINS = 1600;
const MAX_DECODE_BYTES = 90 * 1024 * 1024;

async function loadWaveform(track, token) {
  const note = $("waveNote");
  if (track.size > MAX_DECODE_BYTES) {
    note.textContent = "Waveform skipped (large file)";
    note.hidden = false;
    return;
  }
  note.textContent = "Drawing waveform...";
  note.hidden = false;
  let ctx;
  try {
    const res = await fetch(fileUrl(track.path));
    const data = await res.arrayBuffer();
    if (state.editing?.loadToken !== token) return;
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    const buf = await ctx.decodeAudioData(data);
    if (state.editing?.loadToken !== token) return;
    const peaks = new Float32Array(BINS);
    const per = buf.length / BINS;
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const ch = buf.getChannelData(c);
      for (let b = 0; b < BINS; b++) {
        const from = Math.floor(b * per);
        const to = Math.min(buf.length, Math.floor((b + 1) * per));
        const step = Math.max(1, Math.floor((to - from) / 200));
        let m = 0;
        for (let i = from; i < to; i += step) {
          const v = Math.abs(ch[i]);
          if (v > m) m = v;
        }
        if (m > peaks[b]) peaks[b] = m;
      }
    }
    let top = 0;
    for (const p of peaks) top = Math.max(top, p);
    if (top > 0) for (let i = 0; i < BINS; i++) peaks[i] /= top;
    state.editing.peaks = peaks;
    note.hidden = true;
    drawWave();
  } catch {
    if (state.editing?.loadToken !== token) return;
    note.textContent =
      "No waveform for this file. You can still set the cut with the time boxes and the playhead buttons.";
  } finally {
    ctx?.close?.();
  }
}

const canvas = $("wave");
const g2d = canvas.getContext("2d");
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/**
 * Gain applied by a fade at progress x (0..1). These formulas were checked against ffmpeg's
 * afade output (within 0.003). ffmpeg's "log" and "exp" curves are not offered: they stay near
 * full volume or mute almost immediately, so they make poor fades.
 */
function curveGain(kind, x) {
  x = clamp(x, 0, 1);
  switch (kind) {
    case "tri":
      return x;
    case "hsin":
      return (1 - Math.cos(Math.PI * x)) / 2;
    default:
      return Math.sin((x * Math.PI) / 2);
  }
}
function gainAt(t) {
  const ed = state.editing;
  if (!ed?.info || $("lossless").checked) return 1;
  const curve = $("curve").value;
  const fin = num($("fadeIn")),
    fout = num($("fadeOut"));
  let g = 1;
  if (fin > 0 && t < ed.start + fin) g *= curveGain(curve, (t - ed.start) / fin);
  if (fout > 0 && t > ed.end - fout) g *= curveGain(curve, (ed.end - t) / fout);
  return g;
}

function sizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
  const hgt = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== hgt) {
    canvas.width = w;
    canvas.height = hgt;
  }
  return dpr;
}

function drawWave() {
  const dpr = sizeCanvas();
  const W = canvas.width,
    H = canvas.height;
  g2d.clearRect(0, 0, W, H);
  const ed = state.editing;
  if (!ed?.info) return;
  const dur = ed.info.duration || 1;
  const xOf = (t) => (t / dur) * W;
  const mid = H / 2;
  const colIn = cssVar("--wave-in"),
    colOut = cssVar("--wave-out"),
    colCut = cssVar("--cut"),
    colAcc = cssVar("--accent");

  const barW = Math.max(1, Math.floor(2 * dpr));
  const gap = Math.max(1, Math.floor(1 * dpr));
  for (let x = 0; x < W; x += barW + gap) {
    const t = ((x + barW / 2) / W) * dur;
    let amp = 0.04;
    if (ed.peaks) amp = Math.max(0.03, ed.peaks[Math.min(BINS - 1, Math.floor((x / W) * BINS))]);
    const inside = t >= ed.start && t <= ed.end;
    if (inside) amp *= Math.max(0.02, gainAt(t)); // fades visibly shrink the bars
    const half = amp * (H * 0.44);
    g2d.fillStyle = inside ? colIn : colOut;
    g2d.fillRect(x, mid - half, barW, half * 2);
  }

  const handle = (t) => {
    const x = Math.round(xOf(t));
    g2d.fillStyle = colCut;
    g2d.fillRect(x - Math.floor(dpr), 0, Math.ceil(2 * dpr), H);
    const gw = 10 * dpr;
    g2d.fillRect(t <= ed.start ? x : x - gw, 0, gw, 16 * dpr);
  };
  handle(ed.start);
  handle(ed.end);

  const ph = audio.currentTime || 0;
  if (ph > 0) {
    g2d.fillStyle = colAcc;
    g2d.fillRect(Math.round(xOf(ph)) - Math.floor(dpr / 2), 0, Math.max(1, Math.round(dpr)), H);
  }
  $("tCur").textContent = fmtTime(ph);
}

let drag = null;
function pointerTime(ev) {
  const r = canvas.getBoundingClientRect();
  return clamp((ev.clientX - r.left) / r.width, 0, 1) * state.editing.info.duration;
}
function nearHandle(ev) {
  const ed = state.editing;
  const r = canvas.getBoundingClientRect();
  const px = (t) => r.left + (t / ed.info.duration) * r.width;
  const ds = Math.abs(ev.clientX - px(ed.start));
  const de = Math.abs(ev.clientX - px(ed.end));
  if (Math.min(ds, de) > 9) return null;
  return ds <= de ? "start" : "end";
}
canvas.addEventListener("pointerdown", (ev) => {
  if (!state.editing?.info) return;
  const which = nearHandle(ev);
  canvas.setPointerCapture(ev.pointerId);
  if (which) drag = which;
  else {
    audio.currentTime = pointerTime(ev);
    drawWave();
  }
});
canvas.addEventListener("pointermove", (ev) => {
  if (!state.editing?.info) return;
  if (drag) (drag === "start" ? setStart : setEnd)(pointerTime(ev));
  else canvas.style.cursor = nearHandle(ev) ? "ew-resize" : "pointer";
});
const endDrag = () => {
  drag = null;
};
canvas.addEventListener("pointerup", endDrag);
canvas.addEventListener("pointercancel", endDrag);
new ResizeObserver(() => drawWave()).observe(canvas);

// --- playback ---
function tick() {
  const ed = state.editing;
  if (ed?.info) {
    if (previewing) {
      const t = audio.currentTime;
      if (t >= previewing.end - 0.005) audio.pause();
      else audio.volume = clamp(gainAt(t), 0, 1);
    }
    drawWave();
  }
  rafId = audio.paused ? 0 : requestAnimationFrame(tick);
}
const startTicking = () => {
  if (!rafId) rafId = requestAnimationFrame(tick);
};

audio.addEventListener("play", () => {
  setPlayLabel(true);
  startTicking();
});
audio.addEventListener("pause", () => {
  setPlayLabel(false);
  if (previewing) {
    previewing = null;
    audio.volume = 1;
  }
  drawWave();
});
audio.addEventListener("ended", () => {
  previewing = null;
  audio.volume = 1;
});
audio.addEventListener("seeked", drawWave);
audio.addEventListener("error", () => {
  if (state.editing && audio.getAttribute("src")) {
    setStatus(
      "This file cannot be played here, but you can still set the cut with the time boxes and save it."
    );
  }
});

function stopPlayback() {
  previewing = null;
  audio.volume = 1;
  if (!audio.paused) audio.pause();
}
function playFrom(start, end) {
  audio.volume = 1;
  previewing = end == null ? null : { start, end };
  audio.currentTime = start;
  audio.play().catch((e) => setStatus(`Could not play: ${e}`));
}
function togglePlay() {
  if (audio.paused) {
    previewing = null;
    audio.volume = 1;
    audio.play().catch((e) => setStatus(`Could not play: ${e}`));
  } else audio.pause();
}
$("playBtn").addEventListener("click", togglePlay);
$("showBtn").addEventListener("click", () => {
  if (state.editing)
    invoke("reveal_in_folder", { path: state.editing.path }).catch((e) => setStatus(String(e)));
});
$("startBtn").addEventListener("click", () => {
  previewing = null;
  audio.volume = 1;
  audio.currentTime = 0;
  drawWave();
});
$("previewBtn").addEventListener("click", () => playFrom(state.editing.start, state.editing.end));
$("previewEndBtn").addEventListener("click", () => {
  const ed = state.editing;
  const tail = num($("fadeOut")) + 3;
  playFrom(Math.max(ed.start, ed.end - tail), ed.end);
});

// --- saving the edited copy ---
function showResult({ error, warning, name, output }) {
  const box = $("result");
  box.className = "result " + (error ? "err" : "ok");
  box.replaceChildren();
  if (error) {
    box.append(
      h("p", { class: "err-title" }, "Could not save the edited copy"),
      h("pre", {}, error)
    );
  } else {
    box.append(h("p", {}, h("span", { class: "ok-title" }, "Saved "), `\u201c${name}\u201d`));
    if (warning) box.append(h("p", { class: "warn" }, warning));
    box.append(
      h(
        "div",
        { class: "actions" },
        h(
          "button",
          {
            class: "btn small",
            type: "button",
            "data-key": "y",
            "data-tip": "Edit this copy",
            onclick: () => {
              const t = trackByPath(output);
              if (t) openEditor(t);
            },
          },
          "Edit this cop",
          h("u", {}, "y")
        )
      )
    );
    annotateKeys(box);
  }
  box.hidden = false;
  box.scrollIntoView({ block: "nearest" });
}

$("saveBtn").addEventListener("click", async () => {
  const ed = state.editing;
  if (!ed?.info) return;
  stopPlayback();
  const btn = $("saveBtn");
  btn.disabled = true;
  btn.textContent = "Saving...";
  $("result").hidden = true;
  const lossless = $("lossless").checked;
  const request = {
    path: ed.path,
    start: ed.start,
    end: ed.end,
    fadeIn: lossless ? 0 : num($("fadeIn")),
    fadeOut: lossless ? 0 : num($("fadeOut")),
    curve: $("curve").value,
    lossless,
  };
  try {
    const res = await invoke("cut_audio", { request });
    await refreshList(res.output);
    showResult({ name: res.fileName, output: res.output, warning: res.warning });
    setStatus(`Saved ${res.fileName}`);
  } catch (e) {
    showResult({ error: String(e) });
  } finally {
    btn.replaceChildren("Sa", h("u", {}, "v"), "e edited copy");
    updateFxState();
  }
});
$("editTagsBtn").addEventListener("click", () => {
  const t = state.editing && trackByPath(state.editing.path);
  if (t) openTagEditor(t);
});

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
$("emptyOpenBtn").addEventListener("click", chooseFolder);
$("closePanel").addEventListener("click", closePanel);
$("recursive").addEventListener("change", () => {
  settings.includeSubfolders = $("recursive").checked;
  persist();
  if (state.dir) loadFolder(state.dir, { keepPanel: true });
});
$("filter").addEventListener("input", (ev) => {
  state.filter = ev.target.value;
  renderList();
});
$("filter").addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && $("filter").value) {
    ev.preventDefault();
    ev.stopPropagation();
    $("filter").value = "";
    state.filter = "";
    renderList();
  }
});
// --- sorting: a button in every column header (ascending, descending, none) ---
function setSort(key) {
  const here = state.sort.key === key;
  if (key === "name") state.sort = { key, dir: here ? -state.sort.dir : 1 };
  else if (!here) state.sort = { key, dir: 1 };
  else if (state.sort.dir === 1) state.sort = { key, dir: -1 };
  else state.sort = { key: "name", dir: 1 }; // third click: no sorting, which means by file name
  settings.sortKey = state.sort.key;
  settings.sortDir = state.sort.dir;
  persist();
  renderList();
}
for (const th of document.querySelectorAll("th[data-sort]")) {
  th.querySelector(".sort-btn, .sort-head").addEventListener("click", () =>
    setSort(th.dataset.sort)
  );
}

// --- collapsing columns: click the column name ---
const TAG_COLUMNS = ["title", "artist", "album", "duration", "track", "ext", "size"];
// Column widths in pixels (keep in sync with .col-* in style.css). An empty last column takes the
// free width, so collapsing a column never resizes the others; only the ones after it move left.
const COLUMN_WIDTH = {
  title: 170,
  artist: 130,
  album: 150,
  duration: 100,
  track: 100,
  ext: 100,
  size: 100,
};
const COLLAPSED_WIDTH = 12;
const FIXED_WIDTH = 44 + 220; // the cover column and the file name column (26% of the table, at least 220)
function applyColumns() {
  const collapsed = new Set(settings.collapsedColumns);
  for (const col of TAG_COLUMNS) {
    const th = document.querySelector(`th[data-sort="${col}"]`);
    const btn = th.querySelector(".col-toggle");
    const is = collapsed.has(col);
    $("table").classList.toggle(`hide-${col}`, is);
    th.classList.toggle("is-collapsed", is);
    btn.setAttribute("aria-expanded", String(!is));
    btn.dataset.tip = `${is ? "Expand" : "Collapse"} the ${btn.dataset.label} column`;
    annotateKeys(th);
  }
  const total = TAG_COLUMNS.reduce(
    (sum, col) => sum + (collapsed.has(col) ? COLLAPSED_WIDTH : COLUMN_WIDTH[col]),
    FIXED_WIDTH
  );
  $("table").style.minWidth = `${total}px`;
}
for (const btn of document.querySelectorAll(".col-toggle")) {
  btn.addEventListener("click", () => {
    const col = btn.dataset.col;
    const set = new Set(settings.collapsedColumns);
    if (!set.delete(col)) set.add(col);
    settings.collapsedColumns = TAG_COLUMNS.filter((c) => set.has(c));
    persist();
    applyColumns();
  });
}

// The cover is a square as tall as the tags and the Edit tags button (in both layouts).
const infoBox = document.querySelector(".p-row"); // --cover is inherited by the cover and the player buttons
function fitCover() {
  const hgt = Math.ceil($("pTags").parentElement.getBoundingClientRect().height);
  if (hgt > 0) infoBox.style.setProperty("--cover", `${Math.max(56, hgt)}px`);
  else infoBox.style.removeProperty("--cover");
}
new ResizeObserver(fitCover).observe($("pTags").parentElement);

// --- resizing the panel: drag the edge facing the songs (or use the arrow keys) ---
const PANEL_MIN_WIDTH = 300;
const PANEL_MIN_HEIGHT = 200;
function applyPanelSize() {
  const main = $("main");
  main.style.setProperty("--panel-w", `${settings.panelWidth}px`);
  if (settings.panelHeight > 0) main.style.setProperty("--panel-h", `${settings.panelHeight}px`);
  else main.style.removeProperty("--panel-h");
}
function setPanelSize(px) {
  const box = $("main").getBoundingClientRect();
  if (settings.panelDock === "bottom") {
    settings.panelHeight = Math.round(Math.min(Math.max(px, PANEL_MIN_HEIGHT), box.height - 90));
  } else {
    settings.panelWidth = Math.round(Math.min(Math.max(px, PANEL_MIN_WIDTH), box.width - 240));
  }
  applyPanelSize();
  drawWave();
}
const splitter = $("splitter");
splitter.addEventListener("pointerdown", (ev) => {
  ev.preventDefault();
  splitter.setPointerCapture(ev.pointerId);
  splitter.classList.add("active");
});
splitter.addEventListener("pointermove", (ev) => {
  if (!splitter.classList.contains("active")) return;
  const box = $("main").getBoundingClientRect();
  setPanelSize(settings.panelDock === "bottom" ? box.bottom - ev.clientY : box.right - ev.clientX);
});
const endSplitDrag = () => {
  if (!splitter.classList.contains("active")) return;
  splitter.classList.remove("active");
  persist();
};
splitter.addEventListener("pointerup", endSplitDrag);
splitter.addEventListener("pointercancel", endSplitDrag);
splitter.addEventListener("dblclick", () => {
  settings.panelWidth = 420;
  settings.panelHeight = 0;
  applyPanelSize();
  persist();
  drawWave();
});
splitter.addEventListener("keydown", (ev) => {
  const bottom = settings.panelDock === "bottom";
  const grow = bottom ? "ArrowUp" : "ArrowLeft";
  const shrink = bottom ? "ArrowDown" : "ArrowRight";
  if (ev.key !== grow && ev.key !== shrink) return;
  ev.preventDefault();
  ev.stopPropagation();
  const step = ev.shiftKey ? 96 : 24;
  const now = bottom
    ? $("panel").getBoundingClientRect().height
    : $("panel").getBoundingClientRect().width;
  setPanelSize(now + (ev.key === grow ? step : -step));
  persist();
});

// --- where the song panel sits: at the right, or under the songs ---
function applyDock() {
  const bottom = settings.panelDock === "bottom";
  $("main").classList.toggle("dock-bottom", bottom);
  splitter.setAttribute("aria-orientation", bottom ? "horizontal" : "vertical");
  $("dockLabel").replaceChildren("Doc", h("u", {}, "k"), bottom ? " at right" : " at bottom");
  $("dockBtn").dataset.tip = bottom
    ? "Dock the editor at the right"
    : "Dock the editor at the bottom";
  annotateKeys($("dockBtn").parentElement);
  fitCover();
}
$("dockBtn").addEventListener("click", () => {
  settings.panelDock = settings.panelDock === "bottom" ? "right" : "bottom";
  persist();
  applyDock();
  drawWave();
});

// --- the folding sections remember whether they were open ---
for (const [id, key] of [
  ["controlsBox", "controlsOpen"],
  ["fadesBox", "fadesOpen"],
]) {
  $(id).addEventListener("toggle", () => {
    if (settings[key] === $(id).open) return;
    settings[key] = $(id).open;
    persist();
  });
}

bindTimeInput($("startInput"), setStart);
bindTimeInput($("endInput"), setEnd);
$("startHere").addEventListener("click", () => setStart(audio.currentTime));
$("endHere").addEventListener("click", () => setEnd(audio.currentTime));
for (const id of ["fadeIn", "fadeOut", "curve", "lossless"]) {
  $(id).addEventListener("input", updateFxState);
  $(id).addEventListener("change", updateFxState);
}
// remember the fade the user likes for next time
for (const [id, key] of [
  ["fadeIn", "fadeIn"],
  ["fadeOut", "fadeOut"],
]) {
  $(id).addEventListener("change", () => {
    if (state.editing?.info && canReencode(state.editing.info.codec)) {
      settings[key] = num($(id));
      persist();
    }
  });
}
$("curve").addEventListener("change", () => {
  settings.curve = $("curve").value;
  persist();
});

const focusFilter = () => {
  if ($("filter").disabled) return;
  $("filter").focus();
  $("filter").select();
};

document.addEventListener("keydown", (ev) => {
  if (isMenuOpen() || openDialogEl()) return;
  const k = ev.key;
  if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
    const low = k.toLowerCase();
    if (low === "o") {
      ev.preventDefault();
      return ev.shiftKey ? openSourceDialog() : void chooseFolder();
    }
    if (low === "f") {
      ev.preventDefault();
      return focusFilter();
    }
    if (low === "r") {
      ev.preventDefault();
      return void reloadFolder();
    } // not the webview's own reload
    if (low === "s" && state.editing?.info) {
      ev.preventDefault();
      return $("saveBtn").click();
    }
    return;
  }
  if (k === "F1") {
    ev.preventDefault();
    return openHelp();
  }
  if (k === "F5") {
    ev.preventDefault();
    return void reloadFolder();
  }
  if (k === "Escape" && state.editing && !isTextEntry(ev.target)) {
    ev.preventDefault();
    return closePanel();
  }
  if (
    k === " " &&
    state.editing?.info &&
    !isTextEntry(ev.target) &&
    !["SELECT", "BUTTON", "INPUT"].includes(ev.target.tagName)
  ) {
    ev.preventDefault();
    togglePlay();
  }
});

// The browser's own context menu is never useful here; right-click on a song opens our menu instead.
document.addEventListener("contextmenu", (ev) => ev.preventDefault());

tauri.event?.listen("menu", (ev) => handleMenuAction(ev.payload)).catch(() => {});

installAccessKeys({ getScope: () => openDialogEl() || $("app") });
annotateKeys(document);

(async function init() {
  try {
    setStatus(await invoke("check_ffmpeg"));
  } catch (e) {
    showBanner(String(e));
    setStatus("ffmpeg not found");
  }
  try {
    settings = { ...settings, ...(await invoke("get_settings")) };
  } catch (e) {
    setStatus(`Could not read your settings, using defaults: ${e}`);
  }
  state.sort = { key: settings.sortKey, dir: settings.sortDir };
  $("recursive").checked = settings.includeSubfolders;
  $("controlsBox").open = !!settings.controlsOpen;
  $("fadesBox").open = !!settings.fadesOpen;
  applyColumns();
  applyDock();
  applyPanelSize();
  setPlayLabel(false);
  if (settings.sourceFolder) {
    if (!(await loadFolder(settings.sourceFolder))) {
      showBanner(
        `Your music folder \u201c${settings.sourceFolder}\u201d could not be opened. Check that it still exists, or choose another one from File > Quick change.`
      );
    }
  }
})();
