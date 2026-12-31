import { expect, test } from "vitest";
import { onGlass } from "./glass";

/** A small picture of a slide: light gray glass, and what is painted on it. */
function slide(paint: (x: number, y: number) => number[] | null) {
  const [width, height] = [60, 40];
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const [x, y] = [i % width, Math.floor(i / width)];
    data.set([...(paint(x, y) ?? [238 + (i % 3), 237, 240]), 255], i * 4);
  }
  const there = onGlass({ data, width, height });
  return (x: number, y: number) => there[y * width + x] === 1;
}

test("tissue is something to look at, however pale or small, and dust is not", () => {
  const is = slide((x, y) => {
    if (x >= 20 && y >= 20) return [225, 190, 215]; // pale pink
    if (x === 5 && y === 5) return [200, 120, 180]; // one cell
    return x > 9 && x < 13 && y === 8 ? [120, 122, 121] : null; // a gray speck
  });
  expect([is(40, 30), is(5, 5), is(11, 8), is(15, 15)]).toEqual([true, true, false, false]);
});

test("a picture without bright glass is looked at everywhere", () => {
  const is = slide(() => [90, 120, 70]);
  expect(is(3, 3)).toBe(true);
});
