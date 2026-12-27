// Generic interface pieces: popup menus, modal dialogs, and the keyboard access keys.
import { h, mnemonic } from "./util.js";

// ---------------------------------------------------------------------------
// Popup menu (used for right-click on a song)
// ---------------------------------------------------------------------------
let menuEl = null;
let menuReturn = null;
let menuAnchor = null;

export const isMenuOpen = () => menuEl !== null;

function onOutsidePointer(ev) {
  if (!menuEl || menuEl.contains(ev.target)) return;
  // a click on the button that opened the menu is handled by that button (it toggles)
  if (menuAnchor && menuAnchor.contains(ev.target)) return;
  closeMenu({ restoreFocus: false });
}

export function closeMenu({ restoreFocus = true } = {}) {
  if (!menuEl) return;
  const back = menuReturn;
  menuEl.remove();
  menuEl = null;
  menuReturn = null;
  document.removeEventListener("pointerdown", onOutsidePointer, true);
  document.removeEventListener("keydown", onMenuEscape, true);
  window.removeEventListener("blur", onWindowBlur);
  if (menuAnchor) menuAnchor.setAttribute("aria-expanded", "false");
  menuAnchor = null;
  if (restoreFocus && back && document.contains(back)) back.focus();
}
const onWindowBlur = () => closeMenu({ restoreFocus: false });
function onMenuEscape(ev) {
  if (menuEl && ev.key === "Escape") {
    ev.preventDefault();
    ev.stopPropagation();
    closeMenu();
  }
}

/**
 * items: [{ label: "&Open folder…", hint: "Ctrl+O", disabled, run }, { separator: true }]
 * The letter after "&" is the key that picks the item while the menu is open.
 */
export function openMenu({ items, x, y, returnTo = null, anchor = null, label = "Menu" }) {
  closeMenu({ restoreFocus: false });
  menuReturn = returnTo || anchor || document.activeElement;
  menuAnchor = anchor;
  if (anchor) anchor.setAttribute("aria-expanded", "true");

  const buttons = [];
  const list = h("div", { class: "menu", role: "menu", "aria-label": label });
  for (const it of items) {
    if (it.separator) {
      list.append(h("div", { class: "menu-sep", role: "separator" }));
      continue;
    }
    const m = mnemonic(it.label);
    const b = h(
      "button",
      {
        class: "menu-item",
        type: "button",
        role: "menuitem",
        tabindex: "-1",
        disabled: !!it.disabled,
        "data-mkey": m.key || false,
        "aria-keyshortcuts": m.key ? m.key.toUpperCase() : false,
      },
      h("span", { class: "menu-label" }, m.nodes),
      it.hint ? h("span", { class: "menu-hint" }, it.hint) : null
    );
    b.addEventListener("click", () => {
      closeMenu();
      it.run?.();
    });
    buttons.push(b);
    list.append(b);
  }

  list.addEventListener("keydown", (ev) => {
    const enabled = buttons.filter((b) => !b.disabled);
    const i = enabled.indexOf(document.activeElement);
    const go = (n) => enabled[(n + enabled.length) % enabled.length]?.focus();
    switch (ev.key) {
      case "ArrowDown":
        ev.preventDefault();
        go(i + 1);
        return;
      case "ArrowUp":
        ev.preventDefault();
        go(i < 0 ? -1 : i - 1);
        return;
      case "Home":
        ev.preventDefault();
        go(0);
        return;
      case "End":
        ev.preventDefault();
        go(enabled.length - 1);
        return;
      case "Escape":
        ev.preventDefault();
        ev.stopPropagation();
        closeMenu();
        return;
      case "Tab":
        ev.preventDefault();
        closeMenu();
        return;
    }
    if (ev.key.length === 1 && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      const k = ev.key.toLowerCase();
      const hits = enabled.filter((b) => b.dataset.mkey === k);
      if (hits.length) {
        ev.preventDefault();
        // pressing the same letter again cycles through items that share it
        const next = hits.find((b) => enabled.indexOf(b) > i) || hits[0];
        if (hits.length === 1) next.click();
        else next.focus();
      }
    }
  });

  document.body.append(list);
  // place at the pointer / anchor, then keep it fully on screen
  const r = list.getBoundingClientRect();
  const left = Math.max(4, Math.min(x, window.innerWidth - r.width - 4));
  const top = Math.max(4, Math.min(y, window.innerHeight - r.height - 4));
  list.style.left = `${left}px`;
  list.style.top = `${top}px`;
  menuEl = list;
  document.addEventListener("pointerdown", onOutsidePointer, true);
  document.addEventListener("keydown", onMenuEscape, true);
  window.addEventListener("blur", onWindowBlur);
  buttons.find((b) => !b.disabled)?.focus();
}

// ---------------------------------------------------------------------------
// Modal dialogs (native <dialog>: traps focus, closes with Esc, restores focus afterwards)
// ---------------------------------------------------------------------------
/** Opens a dialog and resolves with its returnValue when it closes. */
export function showDialog(dlg) {
  return new Promise((resolve) => {
    dlg.returnValue = "";
    dlg.addEventListener("close", () => resolve(dlg.returnValue), { once: true });
    dlg.showModal();
  });
}

export const openDialogEl = () => document.querySelector("dialog[open]");

// ---------------------------------------------------------------------------
// Access keys
//   data-key="p"    -> Alt+P focuses or presses that control (shown as an underlined letter)
//   data-shiftkey="2" -> Alt+Shift+2 (matched by physical key, so it works on any keyboard layout)
//   data-bare="["   -> the key on its own, when you are not typing in a field
// Keys only apply inside the active scope: the open dialog, or else the main window.
// ---------------------------------------------------------------------------
const TEXT_TYPES = new Set(["text", "search", "number", "email", "url", "tel", "password"]);
export const isTextEntry = (el) =>
  !!el &&
  (el.tagName === "TEXTAREA" ||
    (el.tagName === "INPUT" && TEXT_TYPES.has(el.type)) ||
    el.isContentEditable);

/** The closed <details> a control hides in (its own summary is always visible). */
function closedFold(el) {
  const d = el.closest("details:not([open])");
  return d && !el.closest("summary") ? d : null;
}

function usable(el) {
  if (el.disabled || el.closest("fieldset:disabled") || el.closest("[hidden]")) return false;
  // a control inside a folded section counts: using its key unfolds the section
  return (closedFold(el) || el).getClientRects().length > 0;
}

function activate(el) {
  const fold = closedFold(el);
  if (fold) fold.open = true;
  if (el.tagName === "SELECT" || isTextEntry(el)) {
    el.focus();
    if (el.select && el.tagName !== "SELECT") el.select();
  } else {
    el.click();
    // keep focus on a pressed button, unless the click opened a menu or dialog that took the focus
    if (
      (el.tagName === "BUTTON" || el.tagName === "SUMMARY") &&
      document.contains(el) &&
      !isMenuOpen() &&
      !openDialogEl()
    )
      el.focus();
  }
}

function keyOf(ev) {
  if (ev.key && ev.key.length === 1) return ev.key.toLowerCase();
  const m = /^(?:Key|Digit)(.)$/.exec(ev.code || "");
  return m ? m[1].toLowerCase() : null;
}

export function installAccessKeys({ getScope, onBlocked = () => false }) {
  document.addEventListener(
    "keydown",
    (ev) => {
      if (isMenuOpen() || onBlocked(ev)) return;
      const k = keyOf(ev);
      if (!k) return;
      const scope = getScope();
      if (ev.altKey && ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
        const code = /^(?:Key|Digit)(.)$/.exec(ev.code || "");
        const el =
          code &&
          [...scope.querySelectorAll("[data-shiftkey]")].find(
            (e) => e.dataset.shiftkey === code[1].toLowerCase() && usable(e)
          );
        if (el) {
          ev.preventDefault();
          ev.stopPropagation();
          activate(el);
          return;
        }
      }
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey) {
        const el = [...scope.querySelectorAll("[data-key]")].find(
          (e) => e.dataset.key === k && usable(e)
        );
        if (el) {
          ev.preventDefault();
          ev.stopPropagation();
          activate(el);
        }
      } else if (
        !ev.altKey &&
        !ev.ctrlKey &&
        !ev.metaKey &&
        !isTextEntry(ev.target) &&
        ev.target.tagName !== "SELECT"
      ) {
        const el = [...scope.querySelectorAll("[data-bare]")].find(
          (e) => e.dataset.bare === k && usable(e)
        );
        if (el) {
          ev.preventDefault();
          activate(el);
        }
      }
    },
    true
  );
}

/** Adds aria-keyshortcuts and a tooltip such as "Play (Alt+P)" to every control that has an access key. */
export function annotateKeys(root = document) {
  for (const el of root.querySelectorAll("[data-key],[data-bare],[data-shiftkey]")) {
    const combo = el.dataset.key
      ? `Alt+${el.dataset.key.toUpperCase()}`
      : el.dataset.shiftkey
        ? `Alt+Shift+${el.dataset.shiftkey.toUpperCase()}`
        : el.dataset.bare;
    el.setAttribute("aria-keyshortcuts", combo);
    const base = (
      el.getAttribute("data-tip") ||
      el.getAttribute("aria-label") ||
      el.labels?.[0]?.textContent ||
      el.textContent ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
    el.title = base ? `${base} (${combo})` : combo;
  }
}
