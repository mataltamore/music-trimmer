// Small helpers shared by the other modules.

export const $ = (id) => document.getElementById(id);

/** Create an element: h("button", {class: "btn", onclick}, "Text", otherNode). Strings are always text, never HTML. */
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === false || v == null) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

/**
 * "&Trim and fade" -> [<u>T</u>, "rim and fade"]. The letter after "&" is the access key.
 * Returns { nodes, key } so menus can both draw and listen for it.
 */
export function mnemonic(label) {
  const i = label.indexOf("&");
  if (i < 0 || i === label.length - 1) return { nodes: [label], key: null };
  return {
    nodes: [label.slice(0, i), h("u", {}, label[i + 1]), label.slice(i + 2)],
    key: label[i + 1].toLowerCase(),
  };
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function fmtTime(t) {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, "0")}`;
}

export function fmtDuration(t) {
  if (!isFinite(t) || t <= 0) return "";
  const total = Math.round(t);
  const hrs = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return hrs > 0
    ? `${hrs}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

export function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function fmtTrack(m) {
  if (!m || m.track == null) return "";
  return m.trackTotal ? `${m.track}/${m.trackTotal}` : String(m.track);
}

/** "83.5", "1:23.5" or "1:02:03" -> seconds, or null when it is not a time. */
export function parseTime(text) {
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

export const fileName = (path) => path.split(/[\\/]/).pop();
