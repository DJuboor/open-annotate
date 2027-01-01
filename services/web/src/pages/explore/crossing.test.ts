import { expect, it } from "vitest";
import { bitsOf } from "@/map/bits";
import { colorOf } from "./colors";
import { colored, colorsOf, originsOf, pickedIn, seeds } from "./crossing";
import type { Layer, MapItem } from "./data";

/**
 * Given items b, c, d, f on a map of voices and a, b, d, e, f on one of words: b, d and f are the
 * points 0, 2, 3 of the first and 1, 2, 4 of the second. Both are in the order of the items.
 */
it("finds the same item on two maps", () => {
  const [voices, words] = [bitsOf(4, [0, 2, 3]), bitsOf(5, [1, 2, 4])];
  const origins = originsOf(5, words, voices);
  expect([...origins]).toEqual([-1, 0, 2, -1, 3]);
  const items = [
    { id: "b", n: 0 },
    { id: "c", n: 1 },
    { id: "f", n: 3 },
    { id: "x", n: null },
  ];
  expect(seeds(items as MapItem[], origins).map(({ id, n }) => [id, n])).toEqual([
    ["b", 1],
    ["f", 4],
  ]);
});

/** Given that an item was deleted between the two questions, no point takes another one's place. */
it("lets nothing fly when the two maps do not agree", () => {
  expect([...originsOf(3, bitsOf(3, [0, 1]), bitsOf(3, [2]))]).toEqual([-1, -1, -1]);
});

/**
 * Given sound before speech on one map and speech first on the next, which also has music: both
 * keep their color, music gets one that none of them has, and what was singled out still is.
 */
it("keeps the color of a value when it is at another place in the next layer", () => {
  const layer = (...values: string[]) =>
    ({ by: "metadata:kind", values: values.map((value) => ({ value, name: value })) }) as Layer;
  const before = layer("sound", "speech");
  const after = colored(layer("speech", "music", "sound"), colorsOf(before));
  const look = (of: Layer, i: number) => colorOf(of, i, false);
  expect(look(after, 0)).toBe(look(before, 1));
  expect(look(after, 2)).toBe(look(before, 0));
  expect([look(before, 0), look(before, 1)]).not.toContain(look(after, 1));
  expect([...pickedIn(before, new Set([1]), after)]).toEqual([0]);
});
