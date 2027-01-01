import { expect, test } from "vitest";
import { Bitmap, measure } from "../canvas/mask";
import type { Payloads, Track } from "../types";
import { shapeAt } from "../video/tracks";
import { painted, slicesOf, trackOf, unpainted, withFollowed, without } from "./stack";

const SIZE = [40, 40] as const;
const COUNT = 20;

/** A square mask with this side around the middle of the picture. */
function square(side: number, x = 20): Payloads["mask"] {
  const bitmap = new Bitmap(...SIZE);
  const [a, b] = [x - side / 2, x + side / 2];
  const [top, low] = [20 - side / 2, 20 + side / 2];
  bitmap.fill([[[a, top], [b, top], [b, low], [a, low]]], 1); // biome-ignore format: a square
  return bitmap.toMask()!;
}
const areas = (track: Track) =>
  Array.from({ length: COUNT }, (_, n) => {
    const shape = shapeAt(track, n) as Payloads["mask"] | null;
    return shape ? measure(shape).area : 0;
  });
const start = (n: number, side: number): Track => ({
  keyframes: [{ frame: n, shape: square(side) }],
  end_frame: n,
});
const paint = (track: Track, n: number, side: number) =>
  painted(track, n, square(side), COUNT, SIZE);
const how = (track: Track) =>
  Object.fromEntries([...slicesOf(track, COUNT)].map(([n, k]) => [n, k.computed ?? "painted"]));

test("slices between two that somebody painted are filled, and only those", () => {
  const track = paint(start(4, 10), 8, 18);
  const sizes = areas(track);
  expect(sizes.map(Boolean)).toEqual(sizes.map((_, n) => n >= 4 && n <= 8));
  expect(sizes[6]).toBeGreaterThan(sizes[5]!);
  expect(sizes[6]).toBeCloseTo(14 * 14, -2);
  expect(how(track)).toEqual({ 4: "painted", 5: "filled", 6: "filled", 7: "filled", 8: "painted" });
});

test("a slice that somebody corrects stays, and those around it fit to it", () => {
  const track = paint(paint(start(4, 10), 10, 10), 7, 20);
  expect(how(track)[7]).toBe("painted");
  expect(areas(track)[7]).toBe(400);
  expect(areas(track)[6]).toBeGreaterThan(150);
  expect(areas(unpainted(track, 7, COUNT, SIZE)!)[7]).toBe(100);
});

test("a slice that was emptied stays empty while its neighbors change", () => {
  const track = without(paint(start(4, 10), 10, 10), 7, COUNT)!;
  expect(areas(track)[7]).toBe(0);
  expect(areas(paint(track, 5, 16))[7]).toBe(0);
  expect(areas(paint(track, 5, 16))[4]).toBe(100);
});

test("what was followed stays when more is painted, and goes when nothing painted is left", () => {
  const found = new Map([5, 6, 7].map((n) => [n, square(12)]));
  const track = withFollowed(start(4, 10), found, COUNT)!;
  expect(how(paint(track, 9, 10))).toEqual({
    4: "painted",
    5: "followed",
    6: "followed",
    7: "followed",
    8: "filled",
    9: "painted",
  });
  expect(without(track, 4, COUNT)).toBeNull();
});

test("something that moved away moves evenly in between", () => {
  const track = painted({ ...start(4, 6), keyframes: [{ frame: 4, shape: square(6, 8) }] }, 8, square(6, 32), COUNT, SIZE); // biome-ignore format: one line
  const { bounds, area } = measure(shapeAt(track, 6) as Payloads["mask"]);
  expect(area).toBe(36);
  expect((bounds.x0 + bounds.x1) / 2).toBeCloseTo(20, 0);
});

test("files that leave out what stays the same are read as they are meant", () => {
  const track = { keyframes: [{ frame: 2, shape: square(8) }, { frame: 5, shape: square(8), hidden: true }, { frame: 9, shape: square(6) }], end_frame: 10 }; // biome-ignore format: one line
  expect([...slicesOf(track, COUNT).keys()]).toEqual([2, 3, 4, 9, 10]);
  expect(areas(trackOf(slicesOf(track, COUNT))!)).toEqual(areas(track));
});

test("slices that a model made stay when others are drawn, emptied or forgotten", () => {
  const keyframes = [4, 5, 6, 7, 8].map((frame) => ({ frame, shape: square(12), computed: "model" as const })); // biome-ignore format: one line
  const track = { keyframes, end_frame: 8 };
  const corrected = paint(track, 6, 20);
  expect(how(corrected)).toEqual({ 4: "model", 5: "model", 6: "painted", 7: "model", 8: "model" });
  expect(how(paint(track, 11, 12))).toMatchObject({ 8: "model", 9: "filled", 10: "filled" });
  expect(how(without(corrected, 6, COUNT)!)).toEqual({ 4: "model", 5: "model", 7: "model", 8: "model" }); // biome-ignore format: one line
  const found = new Map([7, 8, 9].map((n) => [n, square(4)]));
  expect(how(withFollowed(track, found, COUNT)!)).toMatchObject({ 7: "model", 8: "model", 9: "followed" }); // biome-ignore format: one line
});
