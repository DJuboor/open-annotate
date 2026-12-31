// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { View } from "../canvas/draw";
import type { Stage } from "../canvas/stage";
import { usePlace } from "./place";

afterEach(cleanup);
beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
  });
});

/** A stage of this width that shows the whole picture. */
function stage(clientWidth: number, clientHeight = 600) {
  const listeners = new Set<(view: View) => void>();
  const made = {
    host: { clientWidth, clientHeight },
    fitted: true,
    view: { scale: 0.1, x: 0, y: 0 } as View,
    onView: (listener: (view: View) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    moveTo(view: View) {
      made.fitted = false;
      made.view = view;
      for (const each of listeners) each(view);
    },
  };
  return made as typeof made & Stage;
}

it("opens a task where it was left, also in a window of another size", () => {
  // Given a picture that was moved so that 5000, 3000 is in the middle at 150%.
  const before = stage(1000);
  const first = renderHook(() => usePlace(before, "mosaic"));
  before.moveTo({ scale: 1.5, x: 500 - 7500, y: 300 - 4500 });
  first.unmount();

  const after = stage(800, 400);
  renderHook(() => usePlace(after, "mosaic"));
  expect(after.view).toEqual({ scale: 1.5, x: 400 - 7500, y: 200 - 4500 });
  const other = stage(800);
  renderHook(() => usePlace(other, "another"));
  expect(other.fitted).toBe(true);

  // A link to a label has moved the picture already, so it stays there.
  const linked = stage(800);
  linked.moveTo({ scale: 2, x: -10, y: -20 });
  renderHook(() => usePlace(linked, "mosaic"));
  expect(linked.view).toEqual({ scale: 2, x: -10, y: -20 });
});
