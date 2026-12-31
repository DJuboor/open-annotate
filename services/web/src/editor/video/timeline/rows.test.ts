import { expect, test } from "vitest";
import type { Label } from "../../types";
import type { Playback } from "../player";
import { marksOf, PLACES } from "./rows";

/** Given more labels than fit, a class has one line with where its objects are and what was set. */
test("many labels become one line for each class", () => {
  const player = { count: PLACES * 10, fps: 10 } as Playback;
  const track = (id: string, frames: number[]) =>
    ({
      id,
      class_id: "car",
      kind: "bbox",
      attributes: {},
      data: {
        keyframes: frames.map((frame) => ({ frame, shape: { x: 0, y: 0, w: 1, h: 1 } })),
        end_frame: frames.at(-1),
      },
    }) as unknown as Label;
  const cut = { class_id: "cut", kind: "segment", data: { start_ms: 5000, end_ms: 5100 } };
  const everyFrame = Array.from({ length: 41 }, (_, n) => 100 + n);
  const [cars, cuts] = marksOf(
    [track("a", [0, 20, 40]), track("b", everyFrame), { ...cut, id: "c" } as Label],
    player,
  );
  expect([...cars!.there]).toEqual([0, 1, 2, 3, 4, 10, 11, 12, 13, 14]);
  // What a tracker set in every frame says nothing about where to look.
  expect([...cars!.marks].sort((a, b) => a - b)).toEqual([0, 2, 4, 10, 14]);
  expect([...cuts!.marks]).toEqual([5]);
});
