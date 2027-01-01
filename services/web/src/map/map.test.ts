import { beforeAll, describe, expect, it } from "vitest";
import { and, andNot, bitsOf, countBits, fromBase64, has, listBits, or, toBase64 } from "./bits";
import { Camera, flight, type Point, type Rect, type Size, type View } from "./camera";
import { Finder, type MapPoints } from "./find";
import { cardsIn, Gallery, picturesIn } from "./gallery";
import { linesOf, Pictures } from "./pictures";
import { chooseMarks, type NameToPlace, placeNames, pushApart, spreadOut } from "./places";

describe("bits", () => {
  it("reads and writes sets as the server does", () => {
    // Python: base64.b64encode(np.packbits([1,0,0,0,0,0,0,0,0,1,0], bitorder="little"))
    expect(toBase64(bitsOf(11, [0, 9]))).toBe("AQI=");
    expect([...listBits(fromBase64("AQI="))]).toEqual([0, 9]);
    // Python: base64.b64encode(np.array([1, 65535, 258], "<u2"))
    expect([...new Uint16Array(fromBase64("AQD//wIB").buffer)]).toEqual([1, 65535, 258]);
  });

  it("brings back large arrays unchanged", () => {
    const numbers = Uint32Array.from({ length: 50_000 }, (_, i) => Math.imul(i, 0x9e3779b1));
    expect(new Uint32Array(fromBase64(toBase64(numbers)).buffer)).toEqual(numbers);
  });

  it("combines, counts and lists sets", () => {
    const a = bitsOf(20, [0, 7, 8, 19]);
    const b = bitsOf(20, [7, 9, 19]);
    expect([...listBits(and(a, b))]).toEqual([7, 19]);
    expect([...listBits(or(a, b))]).toEqual([0, 7, 8, 9, 19]);
    expect([...listBits(andNot(a, b))]).toEqual([0, 8]);
    expect(countBits(or(a, b))).toBe(5);
    expect([has(a, 8), has(a, 9)]).toEqual([true, false]);
  });
});

/** Points given as shares of the width and of the height. */
function pointsAt(places: Point[], aspect = 1): MapPoints {
  const steps = places.flat().map((share) => Math.round(share * 65535));
  return { count: places.length, places: Uint16Array.from(steps), aspect };
}

/** Points everywhere, always the same ones. */
function scatter(count: number, aspect: number): MapPoints {
  const places = new Uint16Array(2 * count);
  for (let i = 0, state = 1; i < places.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) | 0;
    places[i] = state >>> 16;
  }
  return { count, places, aspect };
}

/** An outline with corners that point inwards. */
const star = (corners: number): Point[] =>
  Array.from({ length: corners }, (_, i) => {
    const turn = (i / corners) * 2 * Math.PI;
    const far = i % 2 ? 0.2 : 0.11;
    return [0.5 + far * Math.cos(turn), 0.3 + far * Math.sin(turn)];
  });

describe("finding points", () => {
  it("finds the closest point within reach, in pixels that are as high as they are wide", () => {
    // On a map twice as wide as high, half of the height is a quarter of the width.
    const finder = new Finder(pointsAt([[0.5, 0.5], [0.6, 0.5], [0.5, 0.8]], 2)); // biome-ignore format: a list of places
    expect(finder.nearest([0.51, 0.25], 0.05)).toBe(0);
    expect(finder.nearest([0.56, 0.25], 0.05)).toBe(1);
    expect(finder.nearest([0.5, 0.36], 0.05)).toBe(2);
    expect(finder.nearest([0.3, 0.25], 0.05)).toBeNull();
  });

  it("does not find points that are not shown", () => {
    const finder = new Finder(pointsAt([[0.5, 0.5], [0.52, 0.5]]), bitsOf(2, [1])); // biome-ignore format: a list of places
    expect(finder.nearest([0.5, 0.5], 0.1)).toBe(1);
    expect(finder.inBox({ x0: 0, y0: 0, x1: 1, y1: 1 })).toEqual([1]);
    const all: Point[] = [[0, 0], [1, 0], [1, 1], [0, 1]]; // biome-ignore format: a list of places
    expect([...listBits(finder.inOutline(all))]).toEqual([1]);
  });

  it("takes points on the outline, and what it goes around twice", () => {
    const places: Point[] = [[0.2, 0.2], [0.4, 0.2], [0.6, 0.2], [0.4, 0.4], [0.61, 0.4]]; // biome-ignore format: a list of places
    const points = pointsAt(places);
    const finder = new Finder(points);
    const at = (n: number) => finder.at(n);
    const box: Point[] = [at(0), at(2), [at(2)[0], 0.6], [at(0)[0], 0.6]];
    expect([...listBits(finder.inOutline(box))]).toEqual([0, 1, 2, 3]);
    expect([...listBits(finder.inOutline([...box, ...box]))]).toEqual([0, 1, 2, 3]);
    expect([...listBits(finder.inOutline(box.toReversed()))]).toEqual([0, 1, 2, 3]);
  });

  it("agrees with looking at every point one by one", () => {
    const points = scatter(20_000, 1.6);
    const finder = new Finder(points);
    const outline = star(60);
    const inside = Array.from({ length: points.count }, (_, n) => n).filter((n) => {
      const [x, y] = finder.at(n);
      let odd = false;
      outline.forEach(([ax, ay], i) => {
        const [bx, by] = outline[(i + 1) % outline.length]!;
        if (ay > y !== by > y && x < ax + ((bx - ax) * (y - ay)) / (by - ay)) odd = !odd;
      });
      return odd;
    });
    expect(inside.length).toBeGreaterThan(1000);
    expect([...listBits(finder.inOutline(outline))]).toEqual(inside);
    const box = { x0: 0.31, y0: 0.1, x1: 0.62, y1: 0.33 };
    const boxed = inside.length && [...Array(points.count).keys()].filter((n) => {
      const [x, y] = finder.at(n);
      return x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1;
    }); // biome-ignore format: short enough
    expect(finder.inBox(box).sort((a, b) => a - b)).toEqual(boxed);
  });
});

describe("places for names, marks and pictures", () => {
  const window = { width: 1000, height: 800 };
  let groups = 0;
  const name = (x: number, y: number, size: number, side: number | null = null): NameToPlace => ({
    text: `Group ${++groups}`,
    at: [x, y],
    width: 100,
    size,
    side,
  });

  it("puts the important name first, the next one on another side, and none below a panel", () => {
    const panel = { x: 0, y: 0, width: 300, height: 800 };
    const names = [name(500, 400, 10), name(505, 402, 90), name(200, 400, 99)];
    expect(placeNames(names, [panel], window, false)).toEqual([1, 0, null]);
  });

  it("writes the name of two groups that are close only once, and of others twice", () => {
    const beach = (x: number, size: number) => ({ ...name(x, 400, size), text: "Beach" });
    const names = [beach(300, 10), beach(450, 90), beach(700, 10), name(440, 500, 5)];
    const isThere = placeNames(names, [], window, false).map((side) => side !== null);
    expect(isThere).toEqual([false, true, true, true]);
  });

  it("names groups all over the map when there is no room for all of 200", () => {
    const names = Array.from({ length: 200 }, (_, i) =>
      name(30 + (i % 20) * 50, 40 + Math.floor(i / 20) * 75, 10),
    );
    const isThere = placeNames(names, [], window, false).map((side) => side !== null);
    const rows = Array.from({ length: 10 }, (_, row) => isThere.slice(row * 20, row * 20 + 20));
    expect(rows.filter((row) => row.some(Boolean)).length).toBeGreaterThan(4);
  });

  it("leaves a name on its side, and while moving also in its place", () => {
    expect(placeNames([name(500, 400, 10, 1)], [], window, false)).toEqual([1]);
    const crowded = Array.from({ length: 9 }, () => name(500, 400, 90));
    const names = [...crowded, name(500, 400, 10, 0)];
    expect(placeNames(names, [], window, true).at(-1)).toBe(0);
    expect(placeNames(names, [], window, false).at(-1)).not.toBe(0);
  });

  it("shows the first marks of many and the one that is open, and the others from close by", () => {
    const marks = Array.from({ length: 60 }, (_, i) => ({
      at: [50 + (i % 10) * 100, 50 + Math.floor(i / 10) * 130] as Point,
      state: i === 44 ? ("current" as const) : i < 3 ? ("done" as const) : ("open" as const),
    }));
    expect(chooseMarks(marks, [], window)).toEqual([44, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const panel = { x: 0, y: 0, width: 500, height: 800 };
    expect(chooseMarks(marks, [panel], window).slice(0, 7)).toEqual([5, 6, 7, 8, 9, 15, 16]);
    const closer = marks.map(({ at: [x, y], state }) => ({ at: [4 * x, 4 * y] as Point, state }));
    expect(chooseMarks(closer, [], window)).toEqual([10, 11, 12, 0, 1, 2]);
  });

  it("pushes marks apart, also from the same spot, and leaves lonely ones alone", () => {
    const at = pushApart([[100, 100], [100, 100], [110, 100], [400, 400]], 30); // biome-ignore format: a list of places
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < i; j++) {
        const apart = Math.hypot(at[i]![0] - at[j]![0], at[i]![1] - at[j]![1]);
        expect(apart).toBeGreaterThan(29);
      }
    }
    expect(at[3]).toEqual([400, 400]);
  });

  it("spreads things until none covers another, in any order, and leaves out who has no room", () => {
    const { count, places } = scatter(300, 1);
    const things = Array.from({ length: count }, (_, n) => ({
      n,
      at: [places[2 * n]! / 100, places[2 * n + 1]! / 100] as Point,
      first: n === 7,
    }));
    const spread = spreadOut(things, 26, 20);
    expect(spread.size).toBeGreaterThan(280);
    expectApart(spread, 26, 20);
    for (const [n, [x, y]] of spread) {
      const [homeX, homeY] = things[n]!.at;
      expect(Math.hypot(x - homeX, y - homeY)).toBeLessThan(70);
    }
    expect(spreadOut([...things].reverse(), 26, 20)).toEqual(spread);

    // A hundred at one spot are too many for the room around it, and the important one is there.
    const crowd = things.slice(0, 100).map((thing) => ({ ...thing, at: [0, 0] as Point }));
    const there = spreadOut(crowd, 26, 20);
    expect(there.size).toBeGreaterThan(10);
    expect(there.size).toBeLessThan(40);
    expect(there.has(7)).toBe(true);
    expectApart(there, 26, 20);
    const right = { x0: 0, y0: -1000, x1: 1000, y1: 1000 };
    for (const [x] of spreadOut(crowd, 26, 20, right).values()) expect(x).toBeGreaterThanOrEqual(0);
  });
});

/** None of these things of one size covers another. */
function expectApart(places: ReadonlyMap<number, Point>, width: number, height: number): void {
  const all = [...places.values()];
  const touching = all.filter(([x, y], i) =>
    all.some(
      ([ox, oy], j) => i < j && Math.abs(x - ox) < width - 1e-9 && Math.abs(y - oy) < height - 1e-9,
    ),
  );
  expect(touching).toEqual([]);
}

/** A map as it is when the page opens: all of it beside the panels, with its pictures or cards. */
function opened(
  points: MapPoints,
  size: Size,
  avoid: Rect[],
  format = picturesIn,
  shown?: number[],
) {
  const finder = new Finder(points, shown ? bitsOf(points.count, shown) : null);
  const gallery = new Gallery(
    finder,
    finder.count,
    (box) => finder.inBox(box),
    () => false,
    format(size),
  );
  const camera = new Camera(points.aspect, points.count);
  camera.resize(size, avoid, () => gallery.whole(camera));
  return { finder, gallery, camera };
}

describe("pictures and cards", () => {
  const window: Size = { width: 1340, height: 880 };
  const panels: Rect[] = [
    { x: 10, y: 10, width: 1320, height: 60 },
    { x: 10, y: 80, width: 340, height: 300 },
    { x: 1100, y: 80, width: 230, height: 110 },
    { x: 560, y: 800, width: 220, height: 60 },
  ];
  /** Where everything is in the window, and how far a picture reaches from there. */
  const seen = ({ finder, gallery, camera }: ReturnType<typeof opened>) => {
    const placed = gallery.placesAt(camera.view.scale, camera.inSight());
    const all = finder.inBox({ x0: -1, y0: -1, x1: 2, y1: 2 });
    const places = all.map((n) => camera.toScreen(placed.get(n) ?? finder.at(n)));
    return { placed, places, size: gallery.sizeAt(camera.view.scale) };
  };

  it("makes a map of a hundred photos of all of them, and one of 20,000 of none", () => {
    const few = opened(scatter(113, 1.6), window, panels);
    const { placed, size } = seen(few);
    expect(few.gallery.fits(113)).toBe(true);
    expect(placed.size).toBeGreaterThan(105);
    expect(size.width).toBeGreaterThan(35);
    expectApart(placed, size.width / few.camera.view.scale, size.height / few.camera.view.scale);
    const many = opened(scatter(20_000, 1.6), window, panels);
    expect(many.gallery.fits(20_000)).toBe(false);
  });

  it("keeps every picture where it is while the map moves and while it grows with it", () => {
    const { gallery, camera } = opened(scatter(20_000, 1.6), window, panels);
    const sight = { x0: 0.4, y0: 0.3, x1: 0.44, y1: 0.33 };
    const scale = window.width / 0.04;
    const before = gallery.placesAt(scale, sight);
    const after = gallery.placesAt(scale, { ...sight, x0: 0.402, x1: 0.442 });
    for (const n of gallery.inBox(sight)) expect(after.get(n)).toEqual(before.get(n));

    const few = opened(scatter(200, 1.6), window, panels);
    const { scale: whole } = few.camera.view;
    expect(few.gallery.placesAt(whole * 0.7, camera.inSight())).toBe(
      few.gallery.placesAt(whole, camera.inSight()),
    );
    expect(few.gallery.sizeAt(whole * 0.7).width).toBeCloseTo(
      few.gallery.sizeAt(whole).width * 0.7,
    );
  });

  it.each([
    [
      "three far apart",
      pointsAt(
        [
          [0, 0],
          [1, 0],
          [0.5, 1],
        ],
        1.6,
      ),
      undefined,
    ],
    [
      "a few close together",
      pointsAt(
        [
          [0.5, 0.5],
          [0.501, 0.5],
          [0.5, 0.502],
          [0.502, 0.501],
        ],
        1.6,
      ),
      undefined,
    ],
    [
      "one far away from the others",
      pointsAt(
        [
          [0.1, 0.1],
          [0.11, 0.1],
          [0.1, 0.12],
          [0.98, 0.99],
        ],
        1.6,
      ),
      undefined,
    ],
    ["a project with the points of one corner", scatter(400, 1.6), [3, 9, 27]],
    [
      "all at the same spot",
      pointsAt(
        [
          [0.5, 0.5],
          [0.5, 0.5],
          [0.5, 0.5],
        ],
        1.6,
      ),
      undefined,
    ],
  ] as [string, MapPoints, number[] | undefined][])(
    "shows %s beside the panels and fills the room",
    (_, points, shown) => {
      for (const [size, avoid] of [
        [window, panels],
        [
          { width: 390, height: 596 },
          [
            { x: 12, y: 4, width: 261, height: 48 },
            { x: 12, y: 56, width: 366, height: 52 },
            { x: 75, y: 528, width: 240, height: 56 },
          ],
        ],
      ] as [Size, Rect[]][]) {
        const { places, size: picture } = seen(opened(points, size, avoid, picturesIn, shown));
        const [w, h] = [picture.width / 2, picture.height / 2];
        for (const [x, y] of places) {
          expect(x - w).toBeGreaterThanOrEqual(0);
          expect(x + w).toBeLessThanOrEqual(size.width);
          expect(y - h).toBeGreaterThanOrEqual(0);
          expect(y + h).toBeLessThanOrEqual(size.height);
          const isBelow = (r: Rect) =>
            x + w > r.x && x - w < r.x + r.width && y + h > r.y && y - h < r.y + r.height;
          expect(avoid.some(isBelow)).toBe(false);
        }
        const spread = (at: 0 | 1) => {
          const all = places.map((place) => place[at]);
          return Math.max(...all) - Math.min(...all);
        };
        const isFilled =
          spread(0) + 2 * w > size.width / 2 || spread(1) + 2 * h > size.height / 3.2;
        expect(isFilled).toBe(true);
      }
    },
  );

  it("lets no panel of a phone lie over a picture, whatever part of a dataset a project has", () => {
    const phone = { width: 390, height: 596 };
    const islands = [
      { x: 12, y: 4, width: 261, height: 48 },
      { x: 12, y: 56, width: 366, height: 52 },
      { x: 75, y: 528, width: 240, height: 56 },
    ];
    const all = scatter(400, 0.65);
    for (let from = 0; from < 360; from += 4) {
      const some = Array.from({ length: 3 + (from % 37) }, (_, i) => from + i);
      const { places, size } = seen(opened(all, phone, islands, picturesIn, some));
      for (const [x, y] of places) {
        expect(y - size.height / 2).toBeGreaterThanOrEqual(0);
        const isBelow = (r: Rect) =>
          Math.abs(r.x + r.width / 2 - x) < (r.width + size.width) / 2 &&
          Math.abs(r.y + r.height / 2 - y) < (r.height + size.height) / 2;
        expect(islands.some(isBelow)).toBe(false);
      }
    }
  });

  it("shows texts as cards of one size as soon as they can be read, as many as have room", () => {
    const texts = opened(scatter(40, 1.6), window, panels, cardsIn);
    const { placed, size } = seen(texts);
    expect(size.width).toBe(150);
    expect(placed.size).toBeGreaterThan(27);
    expect(opened(scatter(300, 1.6), window, panels, cardsIn).gallery.fits(300)).toBe(false);
  });

  it("spreads cards over the free part of a small window, and not over a corner of it", () => {
    const size = { width: 1010, height: 740 };
    const islands = [
      { x: 12, y: 12, width: 986, height: 46 },
      { x: 12, y: 72, width: 340, height: 260 },
      { x: 765, y: 72, width: 233, height: 110 },
      { x: 395, y: 676, width: 222, height: 50 },
    ];
    for (let seed = 0; seed < 8; seed++) {
      const some = Array.from({ length: 40 }, (_, i) => seed * 40 + i);
      const texts = opened(scatter(400, 1.6), size, islands, cardsIn, some);
      const across = seen(texts).places.map(([x]) => x);
      expect(Math.max(...across) - Math.min(...across)).toBeGreaterThan(400);
    }
  });

  it("makes no card again that is in sight, however many come at once", () => {
    const written: string[] = [];
    const write = (words: string) => {
      written.push(words);
      return { width: 1 } as HTMLCanvasElement;
    };
    const nothing = () => {};
    const cards = new Pictures((n) => ({ words: `Card ${n}` }), nothing, nothing);
    const show = (from: number, to: number) => {
      const place: Point = [0, 0];
      const look = { place, marked: false, selected: false, faded: false, color: null };
      // Those that have just come are the first here.
      const points = Array.from({ length: to - from }, (_, i) => ({ n: to - 1 - i, ...look }));
      cards.place(points, () => place, write, true);
    };
    show(0, 380);
    show(0, 560);
    show(0, 560);
    expect(written).toHaveLength(560);
  });

  it("takes the cards of what is on both maps along to the next one", () => {
    const nothing = () => {};
    const write = () => ({ width: 1 }) as HTMLCanvasElement;
    const cards = new Pictures((n) => ({ words: `Card ${n}` }), nothing, nothing);
    const look = { marked: false, selected: false, faded: false, color: null };
    const show = (places: Record<number, Point>) =>
      cards.place(
        Object.entries(places).map(([n, place]) => ({ n: +n, place, ...look })),
        (n) => places[n]!,
        write,
        true,
      );
    for (let i = 0; i < 2; i++) show({ 0: [0, 0], 1: [0.4, 0] }); // written, then shown
    cards.step(1000, false, null, null);
    // The old point 1 is the new point 0, and nothing of the old point 0 is on the new map.
    cards.cross(Int32Array.from([1, -1]));
    show({ 0: [0.8, 0] });
    cards.step(10, false, null, () => 0.5);
    expect(cards.onMap.get(0)!.place[0]).toBeCloseTo(0.6);
    expect([...cards.onMap].filter(([, card]) => card.going)).toHaveLength(1);
  });

  it("breaks the words of a card between words, and cuts what does not fit", () => {
    const letters = (text: string) => text.length;
    expect(linesOf("The cat sat on the mat today", 12, 3, letters)).toEqual([
      "The cat sat",
      "on the mat",
      "today",
    ]);
    expect(linesOf("The cat sat on the mat today", 12, 2, letters)).toEqual([
      "The cat sat",
      "on the mat…",
    ]);
    expect(linesOf("Donaudampfschifffahrt", 10, 2, letters)).toEqual(["Donaudamp…"]);
    expect(linesOf("  \n ", 10, 2, letters)).toEqual([]);
  });
});

describe("the camera", () => {
  let camera: Camera;
  beforeAll(() => {
    camera = new Camera(2, 2100);
    camera.resize({ width: 1000, height: 800 }, []);
  });
  const settle = () => {
    let now = 0;
    while (camera.step(now) && now < 10_000) now += 16;
    return now;
  };
  const near = (a: Point, b: Point) => {
    expect(a[0]).toBeCloseTo(b[0], 3);
    expect(a[1]).toBeCloseTo(b[1], 3);
  };

  it("shows the whole map in the room between the panels", () => {
    const avoid = [{ x: 0, y: 0, width: 300, height: 800 }];
    camera.resize({ width: 1000, height: 800 }, avoid);
    settle();
    near(camera.toScreen([0.5, 0.25]), [650, 400]);
    expect(camera.toScreen([0, 0])[0]).toBeGreaterThan(300);
    expect(camera.toScreen([1, 0])[0]).toBeLessThan(1000);
  });

  it("is in the middle of the room beside a panel from top to bottom, also where it is small", () => {
    const flat = new Camera(2, 2100);
    flat.resize({ width: 1600, height: 200 }, [{ x: 0, y: 0, width: 400, height: 200 }]);
    near(flat.toScreen([0.5, 0.25]), [1000, 100]);
  });

  it("stays where people look at it when a panel opens after they chose something", () => {
    const [size, panel] = [
      { width: 1000, height: 800 },
      { x: 700, y: 0, width: 300, height: 800 },
    ];
    const other = new Camera(2, 2100);
    other.resize(size, []);
    const { view } = other;
    other.hold();
    other.resize(size, [panel]);
    expect(other.moving).toBe(false);
    expect(other.view).toBe(view);
  });

  it("lets a panel lie over a corner without points, and not over one with points", () => {
    const [size, corner] = [
      { width: 1000, height: 800 },
      { x: 760, y: 0, width: 240, height: 200 },
    ];
    const scaleOf = (places: Point[]) => {
      const one = new Camera(1.25, 3);
      const box = { x0: 0, y0: 0, x1: 1, y1: 0.8 };
      const reach = { width: 0, height: 0 };
      one.resize(size, [corner], () => one.fitting({ box, places, reach, margin: 28 }));
      return one.view.scale;
    };
    expect(scaleOf([[0, 0], [0, 0.8], [1, 0.8]])).toBeCloseTo(930, 0); // biome-ignore format: a list of places
    expect(scaleOf([[1, 0], [0, 0.8], [1, 0.8]])).toBeLessThan(760); // biome-ignore format: a list of places
  });

  it("keeps the place under the pointer while it zooms, at once and smoothly", () => {
    const at: Point = [420, 310];
    const place = camera.toMap(at);
    camera.pinch(1.7, at);
    near(camera.toScreen(place), at);
    camera.zoom(2, at);
    camera.zoom(2, at);
    const { scale } = camera.view;
    camera.step(0);
    camera.step(16);
    near(camera.toScreen(place), at);
    expect(settle()).toBeLessThan(1500);
    near(camera.toScreen(place), at);
    expect(camera.view.scale / scale).toBeCloseTo(4, 2);
  });

  it("rolls on after a finger lets go, and stops", () => {
    camera.fit();
    settle();
    const { x, y } = camera.view;
    camera.roll(-1, 0);
    settle();
    expect(camera.moving).toBe(false);
    expect((camera.view.x - x) * camera.view.scale).toBeGreaterThan(250);
    expect(camera.view.y).toBe(y);
  });

  it("never loses the map, and never goes closer than there is something to see", () => {
    camera.drag(1e6, 1e6);
    const [x, y] = camera.toScreen([0, 0]);
    expect([x < 1000, y < 800]).toEqual([true, true]);
    camera.pinch(1e9, [500, 400]);
    const { scale } = camera.view;
    camera.pinch(2, [500, 400]);
    expect(camera.view.scale).toBe(scale);
  });

  it("flies to a box, and is there at once without motion", () => {
    const box = { x0: 0.2, y0: 0.1, x1: 0.3, y1: 0.15 };
    camera.flyToBox(box);
    settle();
    const arrived = camera.view;
    near(camera.toScreen([0.25, 0.125]), camera.middle);
    camera.still = true;
    camera.fit();
    camera.flyToBox(box);
    expect(camera.moving).toBe(false);
    expect(camera.view).toEqual(arrived);
  });

  it("zooms out on a long flight and starts and ends where it should", () => {
    const from: View = { x: 0.1, y: 0.1, scale: 20_000 };
    const to: View = { x: 0.9, y: 0.4, scale: 10_000 };
    const { path } = flight(from, to, 1000);
    expect(path(0).x).toBeCloseTo(0.1);
    expect(path(0).scale).toBeCloseTo(20_000);
    expect(path(0.999).x).toBeCloseTo(0.9, 2);
    expect(path(1)).toBe(to);
    expect(path(0.5).scale).toBeLessThan(3000);
    const [near, closer] = [flight(from, { ...from, scale: 40_000 }, 1000).path(0.5), 28_284];
    expect(near.scale).toBeCloseTo(closer, 0);
  });
});
