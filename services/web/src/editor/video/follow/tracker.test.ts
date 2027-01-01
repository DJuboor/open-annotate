import { expect, it } from "vitest";
import { type Box, type Network, type Picture, Tracker } from "./tracker";

const PICTURE: Picture = { data: new Uint8Array(200 * 200 * 4), width: 200, height: 200 };
const DRAWN: Box = [80, 80, 40, 40];

/** Finds the object in the middle of where it is looked for, as sure as it is told to be. */
const networkWith = (sure: () => number): Network => ({
  template: async () => new Float32Array(49 * 384),
  search: async (_pixels, _lookFor, objects) => ({
    score: new Float32Array(objects * 196).fill(sure()),
    boxes: Float32Array.from({ length: objects * 196 * 4 }, (_, i) => (i % 4 < 2 ? 0.5 : 0.25)),
  }),
});

/** Whether the object is seen in each frame, when the network is so sure in it. */
async function seen(sure: number[], isHidden = false): Promise<string> {
  let now = 0;
  const tracker = new Tracker(networkWith(() => now));
  await tracker.start(1, PICTURE, DRAWN, DRAWN, isHidden);
  let all = "";
  for (now of sure) {
    const { box, earlier = [] } = (await tracker.step(PICTURE, [1])).get(1)!;
    // When it is back, the frames before are known as well.
    if (box) all = all.slice(0, all.length - earlier.length) + "x".repeat(earlier.length);
    all += box ? "x" : "-";
  }
  return all;
}

it("stays on an object that it is sure of", async () => {
  expect(await seen([0.9, 0.8, 0.5, 0.9])).toBe("xxxx");
});

it("loses it when it is not sure, and has it back after three sure frames", async () => {
  expect(await seen([0.9, 0.2, 0.2, 0.9, 0.9, 0.9, 0.9])).toBe("x--xxxx");
  expect(await seen([0.9, 0.2, 0.9, 0.9, 0.2, 0.9])).toBe("x-----");
});

it("does not find again at once what somebody said is gone", async () => {
  // It sees something there, until that is gone as well.
  expect(await seen([0.9, 0.9, 0.9, 0.9], true)).toBe("----");
  expect(await seen([0.9, 0.2, 0.9, 0.9, 0.9], true)).toBe("--xxx");
});
