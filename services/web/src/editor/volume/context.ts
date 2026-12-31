import { useStore } from "zustand";
import type { Viewer, ViewerState } from "./viewer";

/** Part of what is on the screen of a scan: `useViewer(viewer, (s) => s.shades)`. */
export const useViewer = <T>(viewer: Viewer, select: (state: ViewerState) => T): T =>
  useStore(viewer.store, select);
