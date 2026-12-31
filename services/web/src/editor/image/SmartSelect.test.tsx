import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type { Board } from "../canvas/board";
import type { Segmenter, Subject } from "../canvas/tools/smart/segmenter";
import { useSmartSelect } from "./SmartSelect";

vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} }));

/** Given Smart select, which was ready before the photo was: a click on the photo would find nothing. */
it("shows the model a photo that comes after the tool", () => {
  const prepare = vi.fn(async () => {});
  const store = createStore(() => ({ phase: "ready" }));
  const segmenter = { store, prepare } as unknown as Segmenter;
  const board = {
    store: createStore(() => ({ tool: "smart" })),
    addTool() {},
  } as unknown as Board;
  const Photo = ({ subject }: { subject: Subject | null }) =>
    useSmartSelect(board, subject, true, segmenter);
  const { rerender } = render(<Photo subject={null} />);
  expect(prepare).not.toHaveBeenCalled();
  const photo = { key: "own.jpg", width: 6000, height: 4000 } as Subject;
  rerender(<Photo subject={photo} />);
  expect(prepare).toHaveBeenCalledExactlyOnceWith(photo);
});
