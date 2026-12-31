/** Light, dark, or whatever the system uses. public/theme.js applies it before the first paint. */
import { useSyncExternalStore } from "react";
import { create } from "zustand";

export type Theme = "light" | "dark" | "system";

const KEY = "oa-theme";
const system = () => window.matchMedia?.("(prefers-color-scheme: dark)");

function stored(): Theme {
  const value = localStorage.getItem(KEY);
  return value === "light" || value === "dark" ? value : "system";
}

function apply(theme: Theme): void {
  const dark = theme === "dark" || (theme === "system" && system()?.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

export const useTheme = create<{ theme: Theme; setTheme: (theme: Theme) => void }>()((set) => ({
  theme: stored(),
  setTheme: (theme) => {
    if (theme === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, theme);
    apply(theme);
    set({ theme });
  },
}));

system()?.addEventListener("change", () => apply(useTheme.getState().theme));

function watch(changed: () => void): () => void {
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}

/** Whether the page is dark right now, for colors that are worked out in code. */
export const useIsDark = (): boolean =>
  useSyncExternalStore(watch, () => document.documentElement.dataset.theme === "dark");

/** Reads a color of the theme for drawing on a canvas, such as cssColor("accent"). */
export function cssColor(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();
}
