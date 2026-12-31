import { describe, expect, it } from "vitest";
import { within } from "../../geometry";
import { closeUps, partsFor, rate, sentence, sortOut, tokenizer, whollyIn } from "./search";

const PICTURE = { x0: 0, y0: 0, x1: 1000, y1: 500 };
/** What stands where in an invented picture: the kind of thing, and how well the name fits. */
type Place = { at: [x: number, y: number]; kind: 0 | 1 | 2; name: number };

/** What a detector would say about it: each kind has its own direction, and all have one in common. */
function seen(places: Place[]) {
  const logits = new Float32Array(places.length * 256).fill(-9);
  const boxes = new Float32Array(places.length * 4);
  const looks = new Float32Array(places.length * 256);
  for (const [i, { at, kind, name }] of places.entries()) {
    logits[i * 256 + 1] = Math.log(name / (1 - name));
    boxes.set([at[0] / 1000, at[1] / 500, 0.04, 0.08], i * 4);
    looks[i * 256] = 5;
    looks[i * 256 + 1 + kind] = 1;
  }
  return { logits, boxes, looks };
}
const around = ([x, y]: [number, number]) => ({ x0: x - 20, y0: y - 20, x1: x + 20, y1: y + 20 });
const left = (box: { x0: number }) => Math.round(box.x0);

const places: Place[] = [
  { at: [100, 100], kind: 0, name: 0.3 }, // the example
  { at: [300, 100], kind: 0, name: 0.3 },
  { at: [304, 102], kind: 0, name: 0.2 }, // the same thing again
  { at: [500, 100], kind: 0, name: 0.3 }, // labeled already
  { at: [700, 100], kind: 1, name: 0.3 }, // something else that the name fits as well
  { at: [100, 300], kind: 2, name: 0.01 },
  { at: [300, 300], kind: 2, name: 0.01 },
  { at: [500, 300], kind: 1, name: 0.01 },
];

describe("finding what looks like an example", () => {
  it("finds each like thing once, and neither the example nor what is labeled", () => {
    const { found } = rate(seen(places), PICTURE, 1, [around([100, 100])]);
    const labeled = [around([100, 100]), around([500, 100])];
    const good = sortOut(found, labeled, [], "example").filter((f) => f.score >= 0.5);
    expect(good.map((f) => left(f.box))).toEqual([280]);
  });

  it("goes by the name when there is no example", () => {
    const { found, like } = rate(seen(places), PICTURE, 1, []);
    const good = sortOut(found, [around([100, 100])], [], "name").filter((f) => f.score >= 0.5);
    expect(good.map((f) => left(f.box))).toEqual([280, 480, 680]);
    expect(like).toBeNull();
  });

  it("knows the example again in another part of the picture", () => {
    const { like } = rate(seen(places), PICTURE, 1, [around([100, 100])]);
    const part = { x0: 1000, y0: 0, x1: 2000, y1: 500 };
    const { found } = rate(seen(places), part, 1, [], like);
    expect([1080, 1280, 1480]).toContain(left(sortOut(found, [], [], "example")[0]!.box));
  });

  it("finds wheels in a car that is labeled, but no second car", () => {
    const wheel = { box: around([100, 100]), score: 0.9 };
    const car = { x0: 0, y0: 0, x1: 200, y1: 130 };
    expect(sortOut([wheel, { box: car, score: 0.8 }], [], [car], "example")).toHaveLength(1);
    expect(sortOut([wheel], [car], [], "example")).toHaveLength(0);
  });
});

it("cuts words the way the detector learned them", () => {
  const tokens = tokenizer(["[UNK]", "red", "tomato", "##es", ",", "cafe"].join("\n"));
  expect(tokens("Red  tomatoes, Café")).toEqual([1, 2, 3, 4, 5]);
  expect(tokens("xyz")).toEqual([100]);
  const { ids, named } = sentence("red tomatoes", tokens);
  expect([ids.slice(0, 5), named]).toEqual([[101, 1, 2, 3, 1012], 3]);
});

it("looks at a large picture in parts when the example is small in it", () => {
  const small = around([3000, 1000]);
  expect(partsFor(small, [1000, 800])).toEqual([{ x0: 0, y0: 0, x1: 1000, y1: 800 }]);
  const size = [4000, 2000] as const;
  expect(partsFor({ x0: 0, y0: 0, x1: 900, y1: 700 }, size)).toHaveLength(1);
  const [first, ...rest] = partsFor(small, size);
  expect((first.x0 + first.x1) / 2).toBeCloseTo(3000, -1);
  for (let x = 20; x < 4000; x += 90)
    for (let y = 20; y < 2000; y += 90)
      expect(rest.some((part) => within(around([x, y]), part))).toBe(true);
  const cut = { box: { ...small, x0: first.x0 }, score: 1 };
  expect(whollyIn([cut, { box: small, score: 1 }], first, size)).toHaveLength(1);
});

it("looks at small things from close up, and at many of them at once", () => {
  const boxes = [
    around([100, 100]),
    around([140, 120]),
    around([900, 400]),
    { x0: 0, y0: 0, x1: 1000, y1: 480 },
  ];
  const parts = closeUps(boxes, [1000, 500]);
  expect(parts.map((p) => p.of)).toEqual([[0, 1], [2], [3]]);
  expect(parts[0]!.part).toEqual({ x0: 0, y0: 0, x1: 200, y1: 200 });
  expect(parts[2]!.part).toEqual({ x0: 0, y0: 0, x1: 1000, y1: 500 });
});
