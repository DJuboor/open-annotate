import { describe, expect, it, vi } from "vitest";
import { drawShapes, drawVersionNames } from "./draw";
import {
  boxFrom,
  corners,
  keepInside,
  nearestOnOutline,
  type Point,
  resized,
  type Shape,
  shareWithin,
  simplifyRing,
} from "./geometry";
import { Bitmap, decodeCounts, encodeCounts, measure, moveMask, outlineOf, withPart } from "./mask";
// Made by pycocotools (masks) and by the server (fills), so all three must agree.
import fixture from "./masks.fixture.json";

describe("masks", () => {
  const masks = fixture.masks.map((m) => ({ ...m, size: m.size as [number, number] }));

  it.each(masks)("reads and writes the same as pycocotools: $note", (m) => {
    const bitmap = Bitmap.from(m);
    expect(Array.from(bitmap.data).join("")).toBe(m.columns);
    expect(bitmap.toMask()).toEqual({ size: m.size, counts: m.counts });
    const { bounds, area } = measure(m);
    const [x, y, w, h] = m.bbox as [number, number, number, number];
    expect(area).toBe(m.area);
    expect(bounds).toEqual({ x0: x, y0: y, x1: x + w, y1: y + h });
  });

  it.each(masks)("traces an outline that fills the same pixels: $note", (m) => {
    const again = new Bitmap(m.size[1], m.size[0]);
    again.fill(outlineOf(m), 1);
    expect(again.toMask()?.counts).toBe(m.counts);
  });

  it("fills outlines like the server", () => {
    for (const { size, rings, counts } of fixture.fills) {
      const bitmap = new Bitmap(size[1]!, size[0]!);
      bitmap.fill(rings as Point[][], 1);
      expect(bitmap.toMask()?.counts).toBe(counts);
    }
  });

  it("keeps long runs whole", () => {
    const counts = [0, 1, 70_000_000, 3, 2, 90_000_001, 5, 17_000_000_000, 9];
    expect(decodeCounts(encodeCounts(counts))).toEqual(counts);
  });

  it("paints strokes that are as wide as the brush and round at the ends", () => {
    const bitmap = new Bitmap(100, 100);
    bitmap.stroke([20, 50], [80, 50], 10, 1);
    const { bounds, area } = measure(bitmap.toMask()!);
    expect(bounds).toEqual({ x0: 10, y0: 40, x1: 90, y1: 60 });
    expect(Math.abs(area - (60 * 20 + Math.PI * 100))).toBeLessThan(12);
    bitmap.stroke([0, 0], [100, 100], 200, 0);
    expect(bitmap.toMask()).toBeNull();
  });

  it("paints on a part of a picture that is too large for memory", () => {
    const [width, height] = [130_000, 90_000];
    const part = () => new Bitmap(200, 100, 100_000, 50_000);
    const first = part();
    first.stroke([50, 0], [50, 100], 10, 1); // cut off at the top and the bottom
    const mask = withPart(null, first, width, height)!;
    expect(measure(mask)).toMatchObject({
      area: 2000,
      bounds: { x0: 100_040, y0: 50_000, x1: 100_060, y1: 50_100 },
    });
    // What lies outside of the part that is on the screen later stays as it is.
    const below = new Bitmap(200, 100, 100_000, 50_060);
    below.put(mask, 1);
    below.stroke([0, 20], [200, 20], 30, 0);
    const left = withPart(mask, below, width, height)!;
    expect(measure(left)).toMatchObject({ area: 1200, bounds: { y0: 50_000, y1: 50_060 } });
  });

  it("moves by whole pixels and cuts off what leaves the picture", () => {
    const ring = masks.find((m) => m.note === "ring")!;
    expect(measure(moveMask(ring, 3, -2)!).area).toBe(ring.area);
    expect(moveMask(moveMask(ring, 3, -2)!, -3, 2)?.counts).toBe(ring.counts);
    expect(moveMask(ring, 60, 0)).toBeNull();
  });
});

describe("names", () => {
  const size = { width: 900, height: 900, ratio: 1 };
  const box = (name: string, [x, y, w, h]: [number, number, number, number]) =>
    ({ id: name, name, kind: "bbox", data: { x, y, w, h }, color: "#0072b2" }) as Shape;
  /** What is written, and where, by something that draws. */
  const written = (draw: (ctx: CanvasRenderingContext2D) => void) => {
    // biome-ignore format: it only has to be there
    vi.stubGlobal("Path2D", class { rect() {} moveTo() {} lineTo() {} closePath() {} });
    const names: [name: string, x: number, y: number][] = [];
    const known = {
      measureText: () => ({ width: 40 }),
      fillText: (name: string, x: number, y: number) => names.push([name, x, y]),
    };
    draw(
      new Proxy(known, {
        get: (own, key) => own[key as keyof typeof own] ?? (() => {}),
        set: () => true,
      }) as unknown as CanvasRenderingContext2D,
    );
    vi.unstubAllGlobals();
    return names;
  };

  it("leaves out a name that would cover another, until there is room for both", () => {
    const lines = [box("Title", [5, 20, 80, 4]), box("Text", [5, 25, 80, 4])];
    const at = (scale: number) =>
      written((ctx) =>
        drawShapes(ctx, lines, { scale, x: 0, y: 0 }, size, { fill: 0.1, names: true }),
      ).map(([name]) => name);
    expect(at(2)).toEqual(["Title"]);
    expect(at(5)).toEqual(["Title", "Text"]);
  });

  it("puts the names of two versions where they differ", () => {
    // Both begin at the same corner. Ann ends at the right of Bo, and as low as Bo.
    const versions = [box("Ann", [100, 100, 300, 50]), box("Bo", [100, 100, 280, 50])];
    const names = written((ctx) => drawVersionNames(ctx, versions, { scale: 1, x: 0, y: 0 }, size));
    const [ann, bo] = names.map(([name, x, y]) => [name, x > 300, y > 150]);
    expect([ann, bo]).toEqual([
      ["Ann", true, false], // above its right end
      ["Bo", true, true], // below it, as there is no room beside Ann's
    ]);
  });
});

describe("shapes", () => {
  it("resizes a turned box without moving the opposite corner", () => {
    const box = { ...boxFrom([10, 10], [50, 30]), r: 30 };
    const before = corners(box);
    const after = corners(resized(box, [1, 1], [90, 80]));
    expect(after[0][0]).toBeCloseTo(before[0][0], 1);
    expect(after[0][1]).toBeCloseTo(before[0][1], 1);
    expect(after[2][0]).toBeCloseTo(90, 1);
    expect(after[2][1]).toBeCloseTo(80, 1);
  });

  it("turns a box over when a corner is dragged past the other side", () => {
    expect(resized(boxFrom([10, 10], [20, 20]), [1, 1], [4, 2])).toEqual({
      x: 4,
      y: 2,
      w: 6,
      h: 8,
    });
  });

  it("keeps the ratio of a box when asked to", () => {
    const { w, h } = resized(boxFrom([0, 0], [40, 20]), [1, 1], [80, 21], { ratio: true });
    expect(w / h).toBeCloseTo(2);
  });

  it("stops at the edge of the picture", () => {
    const bounds = { x0: 10, y0: 10, x1: 30, y1: 30 };
    const room = { x0: 0, y0: 0, x1: 100, y1: 100 };
    expect(keepInside(bounds, -50, 5, room)).toEqual([-10, 5]);
    expect(keepInside({ ...bounds, x1: 130 }, 20, 0, room)).toEqual([0, 0]);
  });

  it("says how much of a shape is in sight", () => {
    const seen = { x0: 0, y0: 0, x1: 100, y1: 50 };
    expect(shareWithin({ x0: 10, y0: 10, x1: 20, y1: 20 }, seen)).toBe(1);
    expect(shareWithin({ x0: 10, y0: 40, x1: 20, y1: 80 }, seen)).toBe(0.25);
    expect(shareWithin({ x0: -500, y0: -500, x1: 500, y1: 500 }, seen)).toBe(1);
    expect(shareWithin({ x0: 5, y0: 5, x1: 5, y1: 5 }, seen)).toBe(1);
    expect(shareWithin({ x0: 101, y0: 5, x1: 101, y1: 5 }, seen)).toBe(0);
  });

  it("finds the closest edge, across the seam of a ring as well", () => {
    const data = {
      rings: [
        [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
        ] as Point[],
      ],
    };
    expect(nearestOnOutline({ kind: "polygon", data }, [-1, 5])).toEqual({
      distance: 1,
      at: [0, 5],
      line: 0,
      after: 3,
    });
  });

  it("simplifies a ring without losing its corners", () => {
    const side = (a: Point, b: Point) =>
      Array.from(
        { length: 20 },
        (_, i): Point => [a[0] + ((b[0] - a[0]) * i) / 20, a[1] + ((b[1] - a[1]) * i) / 20],
      );
    const c: Point[] = [
      [0, 0],
      [100, 0],
      [100, 60],
      [0, 60],
    ];
    const ring = c.flatMap((p, i) => side(p, c[(i + 1) % 4]!));
    expect(simplifyRing(ring, 0.5)).toEqual(c);
  });
});
