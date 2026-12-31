import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useActiveShortcuts, useShortcuts } from "@/lib/shortcuts";

const editor = vi.hoisted(() => ({ readOnly: false, selected: new Set<string>() }));
vi.mock("../context", () => ({ useEditor: (pick: (s: typeof editor) => unknown) => pick(editor) }));
vi.mock("../Frame", () => ({}));
vi.mock("../canvas/Canvas", () => ({}));

import { Keys } from "./Controls";
import type { Viewer } from "./viewer";

it.each([0, 1])("turns a box with Q only when one is selected, and always lists it: %i", (n) => {
  editor.selected = new Set(["box"].slice(0, n));
  const [adjust, answer] = [vi.fn(), vi.fn()];
  const Questions = () => {
    useShortcuts([{ keys: "q", run: answer }]);
    return null;
  };
  const Help = () =>
    useActiveShortcuts().flatMap(([, keys]) => keys.map((k) => <p key={k.label}>{k.label}</p>));
  render(
    <>
      <Questions />
      <Keys viewer={{ adjust, player: null, scans: { cameras: new Map() } } as unknown as Viewer} />
      <Help />
    </>,
  );
  act(() => fireEvent.keyDown(document.body, { key: "q", code: "KeyQ" }));
  expect([adjust.mock.calls.length, answer.mock.calls.length]).toEqual([n, 1 - n]);
  screen.getByText("Turn left by 1°, with Shift by 10°");
});
