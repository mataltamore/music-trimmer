"use strict";

// ---------------------------------------------------------------------------
// Tauri bridge (window.__TAURI__ is available because withGlobalTauri is on)
// ---------------------------------------------------------------------------
const tauri = window.__TAURI__;
const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
const fileUrl = (path) => tauri.core.convertFileSrc(path);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function fmtTime(t) {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, "0")}`;
}

function fmtDuration(t) {
  const total = Math.round(t);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** "83.5", "1:23.5" or "1:02:03" -> seconds, or null when it is not a time. */
function parseTime(text) {
  const parts = text.trim().replace(",", ".").split(":");
  if (parts.length > 3 || parts.some((p) => p.trim() === "")) return null;
  let total = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!isFinite(n) || n < 0) return null;
    total = total * 60 + n;
  }
  return total;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const EDITED_RE = /\s\(edited(?: (\d+))?\)$/;

// Codecs the backend can re-encode (needed for fades). Keep in sync with encoder_for() in audio.rs.
const REENCODABLE = new Set(["mp3", "opus", "vorbis", "aac", "wmav2", "wmav1", "flac", "alac"]);
const canReencode = (codec) => REENCODABLE.has(codec) || codec.startsWith("pcm_");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  dir: null,
  tracks: [],
  sort: { key: "name", dir: 1 },
  filter: "",
  selected: null, // path
  editing: null, // { track, info, start, end, peaks, loadToken }
};

const audio = $("audio");
let previewing = null; // { start, end } while "Preview cut" / "Preview ending" is running
let rafId = 0;

// ---------------------------------------------------------------------------
// Status + banner
// ---------------------------------------------------------------------------
function setStatus(text) {
  $("status").textContent = text;
}
function showBanner(text) {
  $("banner").textContent = text;
  $("banner").hidden = false;
}

// ---------------------------------------------------------------------------
// Folder + song list
// ---------------------------------------------------------------------------
async function chooseFolder() {
  try {
    const picked = await tauri.dialog.open({ directory: true, multiple: false, title: "Choose your music folder" });
    if (picked) await loadFolder(picked);
  } catch (e) {
    setStatus(`Could not open the folder picker: ${e}`);
  }
}

async function loadFolder(dir, { keepPanel = false } = {}) {
  setStatus("Reading folder...");
  try {
    state.tracks = await invoke("list_audio", { dir, recursive: $("recursive").checked });
  } catch (e) {
    setStatus(`Could not read the folder: ${e}`);
    return;
  }
  state.dir = dir;
  const label = $("dirLabel");
  label.replaceChildren(h("bdi", {}, dir));
  label.title = dir;
  $("filter").disabled = false;
  if (!keepPanel) closePanel();
  renderList();
}

function visibleTracks() {
  const q = state.filter.trim().toLowerCase();
  let list = state.tracks;
  if (q) list = list.filter((t) => (t.relDir + "/" + t.name).toLowerCase().includes(q));
  const { key, dir } = state.sort;
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return [...list].sort((a, b) => {
    let r;
    if (key === "name") r = collator.compare(a.relDir, b.relDir) || collator.compare(a.name, b.name);
    else if (key === "ext") r = a.ext.localeCompare(b.ext) || collator.compare(a.name, b.name);
    else r = a[key] - b[key];
    return r * dir;
  });
}

function renderList(freshPath = null) {
  const tracks = visibleTracks();
  const empty = state.tracks.length === 0;
  $("empty").hidden = !empty && state.dir !== null;
  $("table").hidden = state.dir === null;

  if (state.dir !== null && empty) {
    $("empty").hidden = false;
    $("empty").querySelector("h1").textContent = "No music found here";
    $("empty").querySelector("p").textContent =
      "This folder has no audio files (mp3, opus, ogg, m4a, flac, wav and more). Try another folder, or tick \u201cInclude subfolders\u201d.";
    $("table").hidden = true;
  }

  const rows = $("rows");
  rows.replaceChildren();
  for (const t of tracks) {
    const edited = EDITED_RE.test(t.name.replace(/\.[^.]+$/, ""));
    const tr = h(
      "tr",
      { "data-path": t.path },
      h(
        "td",
        { title: t.path },
        t.relDir ? h("span", { class: "dirpart" }, t.relDir + "\\") : null,
        t.name,
        edited ? h("span", { class: "badge" }, "edited") : null
      ),
      h("td", { class: "muted" }, t.ext),
      h("td", { class: "muted num" }, fmtSize(t.size)),
      h("td", { class: "muted" }, new Date(t.modified * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }))
    );
    if (t.path === state.selected) tr.classList.add("selected");
    if (state.editing && t.path === state.editing.track.path) tr.classList.add("editing");
    if (t.path === freshPath) tr.classList.add("fresh");
    tr.addEventListener("click", () => selectRow(t.path));
    tr.addEventListener("dblclick", () => openEditor(t));
    tr.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      selectRow(t.path);
      openEditor(t);
    });
    rows.append(tr);
  }
  for (const th of document.querySelectorAll("th[data-sort]")) {
    th.setAttribute("aria-sort", th.dataset.sort === state.sort.key ? (state.sort.dir === 1 ? "ascending" : "descending") : "none");
  }
  setStatus(
    state.dir === null
      ? "Ready"
      : `${tracks.length}${tracks.length !== state.tracks.length ? " of " + state.tracks.length : ""} songs`
  );
  if (freshPath) rows.querySelector(".fresh")?.scrollIntoView({ block: "nearest" });
}

function selectRow(path) {
  state.selected = path;
  for (const tr of $("rows").children) tr.classList.toggle("selected", tr.dataset.path === path);
}

function markEditingRow() {
  const p = state.editing?.track.path;
  for (const tr of $("rows").children) tr.classList.toggle("editing", tr.dataset.path === p);
}

// ---------------------------------------------------------------------------
// Editor panel
// ---------------------------------------------------------------------------
async function openEditor(track) {
  stopPlayback();
  const token = Symbol("load");
  state.editing = { track, info: null, start: 0, end: 0, peaks: null, loadToken: token };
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
  if (state.editing?.loadToken !== token) return; // user opened another song meanwhile

  const ed = state.editing;
  ed.info = info;
  ed.start = 0;
  ed.end = info.duration;
  $("pMeta").textContent = [
    track.ext.toUpperCase(),
    fmtDuration(info.duration),
    info.bitrate ? `${Math.round(info.bitrate / 1000)} kbps` : null,
    info.sampleRate ? `${(info.sampleRate / 1000).toFixed(1)} kHz` : null,
    info.channels === 1 ? "mono" : info.channels === 2 ? "stereo" : info.channels ? `${info.channels} ch` : null,
  ]
    .filter(Boolean)
    .join("  \u00b7  ");

  renderTags(info);
  const reencodable = canReencode(info.codec);
  $("lossless").checked = !reencodable;
  $("lossless").disabled = !reencodable;
  $("fadeIn").value = "0";
  $("fadeOut").value = reencodable ? "2" : "0";
  $("curve").value = "qsin";
  setControlsEnabled(true);
  syncInputs();
  updateFxState();

  $("tTotal").textContent = fmtTime(info.duration);
  audio.src = fileUrl(track.path);
  audio.load();

  loadWaveform(track, token);
}

function renderTags(info) {
  const t = info.tags;
  const rows = [
    ["Title", t.title],
    ["Artist", t.artist],
    ["Album", t.album],
    ["Year", t.date || t.year],
    ["Track", t.track || t.tracknumber],
  ].filter(([, v]) => v);
  const dl = $("pTags");
  dl.replaceChildren();
  for (const [k, v] of rows) dl.append(h("dt", {}, k), h("dd", {}, v));
  if (info.hasCover) dl.append(h("dt", {}, "Cover"), h("dd", {}, "embedded picture"));
  if (!dl.children.length) dl.append(h("dd", { class: "none" }, "This file has no tags."));
}

function setControlsEnabled(on) {
  for (const id of ["playBtn", "previewBtn", "previewEndBtn", "startInput", "endInput", "startHere", "endHere", "saveBtn", "fadeIn", "fadeOut", "curve", "lossless"]) {
    $(id).disabled = !on;
  }
}

function closePanel() {
  stopPlayback();
  audio.removeAttribute("src");
  audio.load();
  state.editing = null;
  $("panel").hidden = true;
  $("main").classList.remove("has-panel");
  markEditingRow();
}

function updateFxState() {
  const ed = state.editing;
  if (!ed?.info) return;
  const lossless = $("lossless").checked;
  $("fxGroup").disabled = lossless;
  const supported = canReencode(ed.info.codec);
  $("saveHint").textContent = "";
  if (!supported) {
    $("saveHint").textContent = `Fades are not available for ${ed.info.codec} files. The cut is lossless.`;
  } else {
    $("saveHint").textContent = `Saved next to the original as \u201c${predictName(ed.track)}\u201d. The original stays as it is.`;
  }
  const noop = ed.start <= 0.0005 && ed.end >= ed.info.duration - 0.0005 &&
    (lossless || (num($("fadeIn")) === 0 && num($("fadeOut")) === 0));
  $("saveBtn").disabled = noop;
  if (noop && supported) $("saveHint").textContent = "Move the handles or add a fade to make a change.";
  drawWave();
}

/** Mirrors unique_output_path() in audio.rs so the hint shows the real name in nearly every case. */
function predictName(track) {
  const dot = track.name.lastIndexOf(".");
  const stem = dot > 0 ? track.name.slice(0, dot) : track.name;
  const ext = dot > 0 ? track.name.slice(dot) : "";
  const base = stem.replace(EDITED_RE, "");
  const taken = new Set(state.tracks.filter((t) => t.relDir === track.relDir).map((t) => t.name.toLowerCase()));
  for (let n = 1; n < 10000; n++) {
    const name = `${base} (${n === 1 ? "edited" : "edited " + n})${ext}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
  return `${base} (edited)${ext}`;
}

const num = (input) => {
  const v = Number(input.value);
  return isFinite(v) && v > 0 ? v : 0;
};

// ---------------------------------------------------------------------------
// Start / end handling
// ---------------------------------------------------------------------------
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
      ? `The whole song is kept (${fmtTime(len)}).`
      : `New length ${fmtTime(len)}. Removing ${fmtTime(removed)}.`;
}

function bindTimeInput(input, apply) {
  const commit = () => {
    const t = parseTime(input.value);
    if (t === null) {
      input.classList.add("bad");
      return;
    }
    apply(t);
  };
  input.addEventListener("change", commit);
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") commit();
  });
}

// ---------------------------------------------------------------------------
// Waveform
// ---------------------------------------------------------------------------
const BINS = 1600;
const MAX_DECODE_BYTES = 90 * 1024 * 1024;

async function loadWaveform(track, token) {
  const note = $("waveNote");
  if (track.size > MAX_DECODE_BYTES) {
    note.textContent = "This file is large, so the waveform is skipped. Use the time boxes or the playhead buttons to set the cut.";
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
        const step = Math.max(1, Math.floor((to - from) / 200)); // sample a subset of each bin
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
  } catch (e) {
    if (state.editing?.loadToken !== token) return;
    note.textContent = "No waveform for this file. You can still set the cut with the time boxes and the playhead buttons.";
  } finally {
    ctx?.close?.();
  }
}

const canvas = $("wave");
const g2d = canvas.getContext("2d");

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/**
 * Gain applied by the fades at progress x (0..1). These three formulas were checked against
 * ffmpeg's afade output (within 0.003). ffmpeg's "log" and "exp" curves are deliberately not
 * offered: they stay near full volume or mute almost immediately, so they are poor fades.
 */
function curveGain(kind, x) {
  x = clamp(x, 0, 1);
  switch (kind) {
    case "tri": return x;
    case "hsin": return (1 - Math.cos(Math.PI * x)) / 2;
    default: return Math.sin((x * Math.PI) / 2); // qsin
  }
}
function gainAt(t) {
  const ed = state.editing;
  if (!ed?.info) return 1;
  if ($("lossless").checked) return 1;
  const curve = $("curve").value;
  const fin = num($("fadeIn"));
  const fout = num($("fadeOut"));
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
  const W = canvas.width, H = canvas.height;
  g2d.clearRect(0, 0, W, H);
  const ed = state.editing;
  if (!ed?.info) return;
  const dur = ed.info.duration || 1;
  const xOf = (t) => (t / dur) * W;
  const mid = H / 2;
  const colIn = cssVar("--wave-in"), colOut = cssVar("--wave-out"), colCut = cssVar("--cut"), colAcc = cssVar("--accent");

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

  // handles
  const handle = (t) => {
    const x = Math.round(xOf(t));
    g2d.fillStyle = colCut;
    g2d.fillRect(x - Math.floor(dpr), 0, Math.ceil(2 * dpr), H);
    const gw = 10 * dpr;
    g2d.fillRect(t <= ed.start ? x : x - gw, 0, gw, 16 * dpr);
  };
  handle(ed.start);
  handle(ed.end);

  // playhead
  const ph = audio.currentTime || 0;
  if (ph > 0) {
    g2d.fillStyle = colAcc;
    g2d.fillRect(Math.round(xOf(ph)) - Math.floor(dpr / 2), 0, Math.max(1, Math.round(dpr)), H);
  }
  $("tCur").textContent = fmtTime(ph);
}

// dragging handles / seeking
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
  if (which) {
    drag = which;
  } else {
    audio.currentTime = pointerTime(ev);
    drawWave();
  }
});
canvas.addEventListener("pointermove", (ev) => {
  if (!state.editing?.info) return;
  if (drag) {
    const t = pointerTime(ev);
    if (drag === "start") setStart(t);
    else setEnd(t);
  } else {
    canvas.style.cursor = nearHandle(ev) ? "ew-resize" : "pointer";
  }
});
const endDrag = () => { drag = null; };
canvas.addEventListener("pointerup", endDrag);
canvas.addEventListener("pointercancel", endDrag);
new ResizeObserver(() => drawWave()).observe(canvas);

// ---------------------------------------------------------------------------
// Playback
// ---------------------------------------------------------------------------
function tick() {
  const ed = state.editing;
  if (ed?.info) {
    if (previewing) {
      const t = audio.currentTime;
      if (t >= previewing.end - 0.005) {
        audio.pause();
      } else {
        audio.volume = clamp(gainAt(t), 0, 1);
      }
    }
    drawWave();
  }
  if (!audio.paused) rafId = requestAnimationFrame(tick);
  else rafId = 0;
}

function startTicking() {
  if (!rafId) rafId = requestAnimationFrame(tick);
}

audio.addEventListener("play", () => {
  $("playBtn").textContent = "Pause";
  startTicking();
});
audio.addEventListener("pause", () => {
  $("playBtn").textContent = "Play";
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
    setStatus("This file cannot be played here, but you can still set the cut with the time boxes and save it.");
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

$("playBtn").addEventListener("click", () => {
  if (audio.paused) {
    previewing = null;
    audio.volume = 1;
    audio.play().catch((e) => setStatus(`Could not play: ${e}`));
  } else {
    audio.pause();
  }
});
$("previewBtn").addEventListener("click", () => {
  const ed = state.editing;
  playFrom(ed.start, ed.end);
});
$("previewEndBtn").addEventListener("click", () => {
  const ed = state.editing;
  const tail = Math.max(num($("fadeOut")), 0) + 3;
  playFrom(Math.max(ed.start, ed.end - tail), ed.end);
});

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------
function showResult({ ok, error, warning, name, output }) {
  const box = $("result");
  box.className = "result " + (error ? "err" : "ok");
  box.replaceChildren();
  if (error) {
    box.append(h("p", { class: "err-title" }, "Could not save the edited copy"), h("pre", {}, error));
  } else {
    box.append(h("p", {}, h("span", { class: "ok-title" }, "Saved. "), `Your edited copy is \u201c${name}\u201d.`));
    if (warning) box.append(h("p", { class: "warn" }, warning));
    box.append(
      h(
        "div",
        { class: "actions" },
        h("button", { class: "btn small", type: "button", onclick: () => invoke("reveal_in_folder", { path: output }).catch((e) => setStatus(String(e))) }, "Show in folder"),
        h("button", { class: "btn small", type: "button", onclick: () => {
          const t = state.tracks.find((x) => x.path === output);
          if (t) openEditor(t);
        } }, "Edit this copy")
      )
    );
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
    path: ed.track.path,
    start: ed.start,
    end: ed.end,
    fadeIn: lossless ? 0 : num($("fadeIn")),
    fadeOut: lossless ? 0 : num($("fadeOut")),
    curve: $("curve").value,
    lossless,
  };
  try {
    const res = await invoke("cut_audio", { request });
    state.tracks = await invoke("list_audio", { dir: state.dir, recursive: $("recursive").checked });
    renderList(res.output);
    showResult({ name: res.fileName, output: res.output, warning: res.warning });
    setStatus(`Saved ${res.fileName}`);
  } catch (e) {
    showResult({ error: String(e) });
  } finally {
    btn.textContent = "Save edited copy";
    updateFxState();
  }
});

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
$("openBtn").addEventListener("click", chooseFolder);
$("emptyOpenBtn").addEventListener("click", chooseFolder);
$("closePanel").addEventListener("click", closePanel);
$("recursive").addEventListener("change", () => state.dir && loadFolder(state.dir, { keepPanel: true }));
$("filter").addEventListener("input", (ev) => {
  state.filter = ev.target.value;
  renderList();
});
for (const th of document.querySelectorAll("th[data-sort]")) {
  th.querySelector("button").addEventListener("click", () => {
    const key = th.dataset.sort;
    state.sort = { key, dir: state.sort.key === key ? -state.sort.dir : 1 };
    renderList();
  });
}

bindTimeInput($("startInput"), (t) => setStart(t));
bindTimeInput($("endInput"), (t) => setEnd(t));
$("startHere").addEventListener("click", () => setStart(audio.currentTime));
$("endHere").addEventListener("click", () => setEnd(audio.currentTime));
for (const id of ["fadeIn", "fadeOut", "curve", "lossless"]) {
  $(id).addEventListener("input", updateFxState);
  $(id).addEventListener("change", updateFxState);
}

document.addEventListener("keydown", (ev) => {
  const tag = ev.target.tagName;
  if (ev.key === "Escape" && state.editing) closePanel();
  if (ev.key === " " && state.editing?.info && tag !== "INPUT" && tag !== "SELECT" && tag !== "BUTTON") {
    ev.preventDefault();
    $("playBtn").click();
  }
});

// Stop the browser's own context menu everywhere in the app (right-click on a song opens the editor).
document.addEventListener("contextmenu", (ev) => ev.preventDefault());

(async function init() {
  try {
    const v = await invoke("check_ffmpeg");
    setStatus(v);
  } catch (e) {
    showBanner(String(e));
    setStatus("ffmpeg not found");
  }
})();
