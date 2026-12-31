/**
 * Keyboard shortcuts. Each screen lists its own with useShortcuts; the help sheet (?) shows
 * whatever is active, so it is never out of date.
 *
 * Keys are written "mod+z", "shift+a", "1", "space", "arrowleft", "?". mod is Cmd on a Mac and
 * Ctrl elsewhere. hold is Ctrl on a Mac and Alt elsewhere, the keys that never write a character
 * there, for shortcuts that work while somebody types. Letters and digits work on every keyboard layout.
 */
import { createContext, type RefObject, use, useEffect, useRef, useState } from "react";
import { create } from "zustand";

export interface Shortcut {
  keys: string | string[];
  /** What it does, for the help sheet. Leave it out to keep the shortcut out of the sheet. */
  label?: string;
  group?: string;
  run: (event: KeyboardEvent) => void;
  /** Also while somebody types in a field. Off by default. */
  inFields?: boolean;
  /** Also while the key is held down. Off by default. */
  repeat?: boolean;
  /** Also while the focus is in a sheet, for the keys of the sheet itself. Off by default. */
  inSheet?: boolean;
  /** Also while the focus is in any sheet or dialog. Off by default. */
  anywhere?: boolean;
  /** When it returns false, the key does what it would do without this shortcut. */
  when?: (event: KeyboardEvent) => boolean;
}

interface Layer {
  id: symbol;
  shortcuts: Shortcut[];
  isFirst: boolean;
}

export const isMac = /mac|iphone|ipad/i.test(navigator.platform);

const useLayers = create<{ layers: Layer[] }>()(() => ({ layers: [] }));

/**
 * Shortcuts below this provider work only while the focus is inside of an element, for something
 * with its own keys that is one part of a page.
 */
export const ShortcutScope = createContext<RefObject<HTMLElement | null> | null>(null);

/**
 * Makes shortcuts work while the component is mounted. Later layers win over earlier ones; one
 * whose shortcuts change stays where it is. With isFirst they win over everything, for letters that
 * go into a field while nobody has clicked it.
 */
export function useShortcuts(shortcuts: Shortcut[], enabled = true, isFirst = false): void {
  const scope = use(ShortcutScope);
  const [id] = useState(() => Symbol("shortcuts"));
  const latest = useRef(shortcuts);
  latest.current = shortcuts;
  const shape = shortcuts.map((s) => `${[s.keys].flat().join("|")}:${s.label ?? ""}`).join(";");
  useEffect(() => {
    if (!enabled) return;
    useLayers.setState(({ layers }) => ({
      layers: [...layers, { id, shortcuts: [], isFirst }].sort(
        (a, b) => Number(a.isFirst) - Number(b.isFirst),
      ),
    }));
    return () =>
      useLayers.setState(({ layers }) => ({ layers: layers.filter((l) => l.id !== id) }));
  }, [enabled, isFirst, id]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: shape stands for the shortcuts, whose functions change on every render
  useEffect(() => {
    if (!enabled) return;
    const stable = latest.current.map((s, i) => ({
      ...s,
      run: (event: KeyboardEvent) => latest.current[i]?.run(event),
      when: (event: KeyboardEvent) =>
        (!scope || !!scope.current?.contains(document.activeElement)) &&
        (latest.current[i]?.when?.(event) ?? true),
    }));
    useLayers.setState(({ layers }) => ({
      layers: layers.map((l) => (l.id === id ? { ...l, shortcuts: stable } : l)),
    }));
  }, [enabled, shape, scope, id]);
}

/** Where the focus is. A menu, or a list to choose from, has its own keys and no others. */
export type Place = "page" | "sheet" | "dialog" | "menu";

export function placeOf(target: Element | null): Place {
  const overlay = target?.closest(OVERLAY);
  if (!overlay) return "page";
  if (overlay.matches("[data-sheet]")) return "sheet";
  return overlay.matches('[role="dialog"], [role="alertdialog"]') ? "dialog" : "menu";
}

const worksIn = (place: Place, { inSheet, anywhere }: Shortcut): boolean =>
  place === "page" || (place !== "menu" && !!anywhere) || (place === "sheet" && !!inSheet);

/** The shortcuts with a label that work in a place, by group, for the help sheet. */
export function useActiveShortcuts(
  place: Place = "page",
): [group: string, shortcuts: Shortcut[]][] {
  const all = useLayers((s) => s.layers);
  const layers = all.map((l) => ({ shortcuts: l.shortcuts.filter((s) => worksIn(place, s)) }));
  const groups = new Map<string, Shortcut[]>();
  // Keys that a later layer took do something else now.
  const winners = new Map(
    layers.flatMap((l) => l.shortcuts.flatMap((s) => [s.keys].flat().map((k) => [k, l] as const))),
  );
  const active = layers.flatMap((l) =>
    l.shortcuts.map((s) => ({ ...s, keys: [s.keys].flat().filter((k) => winners.get(k) === l) })),
  );
  for (const shortcut of active) {
    if (!shortcut.label || !shortcut.keys.length) continue;
    const group = shortcut.group ?? "General";
    groups.set(group, [...(groups.get(group) ?? []), shortcut]);
  }
  return [...groups];
}

/**
 * Where work has its own keys, inside of data-work, they work again as soon as something closes. The
 * button that opened it would take Enter, Space and the arrows. Tab still goes on from that button.
 */
export function backToWork(event: Event, opener: HTMLElement | null): void {
  if (!opener?.closest("[data-work]")) return;
  event.preventDefault();
  if (document.activeElement !== document.body) return; // something else has the focus already
  opener.focus({ preventScroll: true });
  opener.blur();
}

const EDITABLE =
  "input:not([type=checkbox]):not([type=radio]):not([type=range]), textarea, select, [contenteditable]:not([contenteditable=false])";
// A list that is part of the page and not a popup says so with data-in-page.
const OVERLAY =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]:not([data-in-page])';

let hasTyped = false;
for (const moves of ["focusin", "focusout"])
  window.addEventListener(moves, () => {
    hasTyped = false;
  });
window.addEventListener("input", () => {
  hasTyped = true;
});
/** Whether what somebody did last is in the field with the caret, which then takes it back itself. */
export const isLastInField = () => hasTyped;

/** The key without modifiers, independent of the keyboard layout for letters and digits. */
function keyOf(event: KeyboardEvent): string {
  const { key, code } = event;
  if (key === " ") return "space";
  if (/^Digit\d$/.test(code) && !event.shiftKey) return code.slice(5);
  if (/^Key[A-Z]$/.test(code) && (event.altKey || !/^[a-z]$/i.test(key))) {
    return code.slice(3).toLowerCase();
  }
  return key.toLowerCase();
}

export function matches(event: KeyboardEvent, keys: string): boolean {
  const parts = keys.toLowerCase().split("+");
  const key = parts.pop() || "+";
  // Many keyboards write [ with Option, or with AltGr, which some browsers report as Ctrl and Alt.
  if (/^[^a-z0-9]$/.test(keys) && event.altKey && (isMac || event.ctrlKey))
    return event.key === key;
  const mod = isMac ? event.metaKey : event.ctrlKey;
  const other = isMac ? event.ctrlKey : event.metaKey;
  const hold = parts.includes("hold");
  if (parts.includes("mod") !== mod || other !== (hold && isMac)) return false;
  if (event.altKey !== (parts.includes("alt") || (hold && !isMac))) return false;
  // Symbols such as ? need Shift on some keyboards and not on others.
  const isSymbol = key.length === 1 && !/[a-z0-9]/.test(key);
  if (!isSymbol && parts.includes("shift") !== event.shiftKey) return false;
  // With Shift, the key of a digit writes another character on every layout.
  return keyOf(event) === key || (event.shiftKey && event.code === `Digit${key}`);
}

// While somebody composes a word, as for Japanese, the keys belong to the input method and to nobody
// else. Safari reports the Enter that ends it after the end, only with the number 229.
window.addEventListener(
  "keydown",
  (event) => {
    if (event.isComposing || event.keyCode === 229) event.stopImmediatePropagation();
  },
  { capture: true },
);

window.addEventListener("keydown", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  // A tick box stops Enter because it does not tick by it, and stops Cmd+Enter along with it.
  const submits = event.key === "Enter" && (event.metaKey || event.ctrlKey);
  const isLeft = submits && target?.matches('[role="checkbox"], [role="radio"]');
  if (event.defaultPrevented && !isLeft) return;
  const place = placeOf(target);
  const typing = target?.closest(EDITABLE) != null;
  for (const layer of useLayers.getState().layers.toReversed()) {
    for (const shortcut of layer.shortcuts) {
      if (!worksIn(place, shortcut)) continue;
      if ((typing && !shortcut.inFields) || (event.repeat && !shortcut.repeat)) continue;
      if (![shortcut.keys].flat().some((keys) => matches(event, keys))) continue;
      if (shortcut.when?.(event) === false) continue;
      event.preventDefault();
      shortcut.run(event);
      return;
    }
  }
});

const MAC: Record<string, string> = {
  hold: "⌃",
  mod: "⌘",
  shift: "⇧",
  alt: "⌥",
  enter: "↩",
  backspace: "⌫",
};
const PC: Record<string, string> = {
  hold: "Alt",
  mod: "Ctrl",
  shift: "Shift",
  alt: "Alt",
  enter: "Enter",
};
const BOTH: Record<string, string> = {
  arrowleft: "←",
  arrowright: "→",
  arrowup: "↑",
  arrowdown: "↓",
  escape: "Esc",
  space: "Space",
  delete: "Del",
  tab: "Tab",
  home: "Home",
  end: "End",
  pageup: "PgUp",
  pagedown: "PgDn",
};

/** "mod+z" → ["⌘", "Z"], to show on screen. */
export function keyCaps(keys: string): string[] {
  const parts = keys === "+" ? ["+"] : keys.split("+").map((p) => p || "+");
  return parts.map(
    (p) => (isMac ? MAC : PC)[p] ?? BOTH[p] ?? (p.length === 1 ? p.toUpperCase() : p),
  );
}
