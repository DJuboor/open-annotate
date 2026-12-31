import { describe, expect, it } from "vitest";
import {
  cutOut,
  fewerPoints,
  join,
  overlapOf,
  toBox,
  toMask,
  toPolygon,
  toTurnedBox,
} from "./convert";
import { corners, type Point } from "./geometry";
import { Bitmap, measure } from "./mask";

const W = 400;
const H = 300;
const box = (x: number, y: number, w: number, h: number, r?: number) =>
  ({ kind: "bbox", data: { x, y, w, h, ...(r && { r }) } }) as const;

/** Something with curves, corners, a hole, thin parts and separate pieces. */
function drawing() {
  const bitmap = new Bitmap(W, H);
  bitmap.stroke([80, 90], [150, 120], 45, 1);
  bitmap.stroke([110, 105], [118, 108], 17, 0);
  bitmap.stroke([150, 120], [330, 250], 4, 1);
  bitmap.fill(
    [
      [
        [250, 30],
        [370, 60],
        [300, 140],
        [280, 90],
      ],
    ],
    1,
  );
  bitmap.stroke([60, 240], [60, 240], 12, 1);
  return bitmap.toMask()!;
}

describe("shapes into other shapes", () => {
  it("draws an outline around a mask with few points, less than a pixel off", () => {
    const mask = drawing();
    const outline = toPolygon({ kind: "mask", data: mask }, 1)!;
    const again = toMask({ kind: "polygon", data: outline }, W, H)!;
    expect(overlapOf(mask, again)).toBeGreaterThan(0.98);
    expect(outline.rings.length).toBe(4);
    expect(outline.rings.flat().length).toBeLessThan(130);
  });

  it.each([4, 7, 12, 40])("keeps a circle of radius %i round", (radius) => {
    const bitmap = new Bitmap(100, 100);
    bitmap.stroke([50, 50], [50, 50], radius, 1);
    const mask = bitmap.toMask()!;
    const outline = toPolygon({ kind: "mask", data: mask }, 1)!;
    const again = toMask({ kind: "polygon", data: outline }, 100, 100)!;
    expect(overlapOf(mask, again)).toBeGreaterThan(0.98);
  });

  it("keeps the edges of a mask in the corner of the picture", () => {
    const mask = toMask(box(0, 0, 40, 30), W, H)!;
    expect(measure(mask)).toEqual({ bounds: { x0: 0, y0: 0, x1: 40, y1: 30 }, area: 1200 });
    expect(
      toMask({ kind: "polygon", data: toPolygon({ kind: "mask", data: mask })! }, W, H),
    ).toEqual(mask);
  });

  it("finds the box around a turned box", () => {
    expect(toBox(box(100, 100, 40, 20, 90))).toEqual({ x: 110, y: 90, w: 20, h: 40 });
  });

  it.each([
    [box(90, 95, 40, 20, 30), 40, 20, 30],
    [box(90, 95, 40, 20, 200), 40, 20, 210], // faces the other way
    [box(90, 95, 20, 40, 100), 20, 40, 120], // the front is at a short side
  ])("turns a box like the example %#", (example, w, h, r) => {
    const outline = corners({ x: 180, y: 90, w: 40, h: 20, r: 30 });
    const { data } = example;
    expect(toTurnedBox(outline, data)).toMatchObject({
      w: expect.closeTo(w, 0),
      h: expect.closeTo(h, 0),
      r: expect.closeTo(r, 0),
    });
  });

  it("joins overlapping outlines, and keeps the points of those apart", () => {
    const [a, b, c] = [box(10, 10, 60, 40), box(50, 30, 60, 40), box(200, 200, 20, 20)].map(
      (s) => ({ kind: "polygon", data: toPolygon(s)! }) as const,
    );
    const joined = join([a!, b!], ["polygon"], W, H)!;
    expect(joined.kind).toBe("polygon");
    const area = measure(toMask(joined, W, H)!).area;
    expect(Math.abs(area - (2400 + 2400 - 400))).toBeLessThan(40);
    expect(join([a!, c!], ["polygon"], W, H)!.data).toEqual({
      rings: [...a!.data.rings, ...c!.data.rings],
    });
    expect(join([box(0, 0, 10, 10), box(30, 5, 10, 10)], ["bbox", "polygon"], W, H)).toEqual({
      kind: "bbox",
      data: { x: 0, y: 0, w: 40, h: 15 },
    });
  });

  it("cuts one shape out of another", () => {
    const cut = cutOut(box(10, 10, 60, 40), box(30, 0, 10, 200), ["mask"], W, H)!;
    expect(measure(cut.data as never).area).toBe(50 * 40);
    expect(cutOut(box(10, 10, 5, 5), box(0, 0, 50, 50), ["mask"], W, H)).toBeNull();
    expect(cutOut(box(10, 10, 5, 5), box(0, 0, 50, 50), ["bbox"], W, H)).toBeNull();
  });

  it("leaves no strips where two outlines of one edge do not lie on each other", () => {
    const roof = new Bitmap(W, H);
    for (const { data } of [box(10, 10, 200, 100), box(210, 50, 35, 4)])
      roof.fill([corners(data)], 1); // and a gutter, as narrow as the strips will be
    const whole = { kind: "mask", data: roof.toMask()! } as const;
    const half = box(5, 13, 105, 94);
    const left = (narrow?: number) => cutOut(whole, half, ["mask"], W, H, narrow)!.data as never;
    expect(measure(left()).bounds.x0).toBe(10);
    const { bounds, area } = measure(left(8));
    expect(bounds.x0).toBeGreaterThan(107);
    expect(bounds.x1).toBe(245);
    expect(area).toBeGreaterThan(100 * 100 + 35 * 4 - 20);
    // A frame is meant to be narrow, and strips alone are nothing.
    const frame = cutOut(box(10, 10, 60, 60), box(13, 13, 54, 54), ["mask"], W, H, 8)!;
    expect(measure(frame.data as never).area).toBe(60 * 60 - 54 * 54);
    expect(cutOut(box(10, 10, 60, 60), box(5, 12, 80, 56), ["mask"], W, H, 8)).toBeNull();
  });

  it("leaves out points that are not needed", () => {
    const ring: Point[] = [
      [0, 0],
      [50, 0.3],
      [100, 0],
      [100, 100],
      [0, 100],
    ];
    expect(fewerPoints({ kind: "polygon", data: { rings: [ring] } }, 1)).toEqual({
      rings: [ring.toSpliced(1, 1)],
    });
    expect(fewerPoints({ kind: "polygon", data: { rings: [ring] } }, 0.1)).toBeNull();
  });
});
