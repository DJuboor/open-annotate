/**
 * Where names, marks and pictures go, so that they do not lie on top of each other.
 *
 * All of it is worked out anew for every frame. To keep things from jumping while the map moves,
 * what was there in the last frame goes first and stays where it was as long as it can.
 */
import { type Box, type Point, type Rect, type Size, shared } from "./camera";

/** Middle of a name from the place it belongs to, in pixels. `half` is half of its width. */
const SIDES: ((half: number) => Point)[] = [
  () => [0, -28],
  () => [0, 28],
  () => [0, -46],
  () => [0, 46],
  (half) => [half + 30, 0],
  (half) => [-half - 30, 0],
  () => [0, -64],
  () => [0, 64],
];
const NAME_HEIGHT = 18;
/** More names than one for this many square pixels are noise. */
const ROOM_FOR_NAME = 28_000;
/** On a phone, a name that is further away seems to belong to the next group. */
const NARROW = 600;
/** The same name again within so many pixels says nothing new. */
const AGAIN = 200;

export interface NameToPlace {
  readonly text: string;
  /** Where on the window its group is. */
  readonly at: Point;
  readonly width: number;
  /** How important it is. */
  readonly size: number;
  /** The side it had in the last frame, or null when it was not there. */
  readonly side: number | null;
}

/** Where a name goes on this side of its place, from the place. */
export const offsetOf = (side: number, width: number): Point => SIDES[side]!(width / 2);

/**
 * Chooses a side for every name, or null for names without room. The important ones choose first;
 * while the map moves, those that are there already do.
 *
 * @param taken Where no name may be, such as below panels.
 * @param pictures What names lie over, so each takes the side on which it hides the least.
 */
export function placeNames(
  names: readonly NameToPlace[],
  taken: readonly Rect[],
  { width, height }: Size,
  moving: boolean,
  pictures: readonly Rect[] = [],
): (number | null)[] {
  const rects = [...taken];
  const placed: NameToPlace[] = [];
  const sides: (number | null)[] = names.map(() => null);
  let left = Math.max(6, Math.round((width * height) / ROOM_FOR_NAME));
  const first = (i: number) => (moving && names[i]!.side !== null ? 1 : 0);
  const order = names
    .map((_, i) => i)
    .sort((a, b) => first(b) - first(a) || names[b]!.size - names[a]!.size || a - b);
  // Of more names than there is room for, the first ones stand all over the map.
  const apart = Math.sqrt(ROOM_FOR_NAME) * 0.8;
  const rounds = names.length > left ? [apart, 0] : [0];
  for (const [i, least] of rounds.flatMap((least) => order.map((i) => [i, least] as const))) {
    if (!left) break;
    if (sides[i] !== null) continue;
    const { text, at, width: wide, side: last } = names[i]!;
    // A place outside of the window has its name outside as well.
    if (at[0] < 0 || at[1] < 0 || at[0] > width || at[1] > height) continue;
    const far = (b: NameToPlace) => Math.hypot(b.at[0] - at[0], b.at[1] - at[1]);
    if (placed.some((b) => far(b) < (b.text === text ? AGAIN : least))) continue;
    const tries = SIDES.map((_, side) => side).slice(0, width < NARROW ? 4 : undefined);
    if (last !== null) tries.unshift(last);
    let best: { side: number; rect: Rect; hides: number } | null = null;
    for (const side of tries) {
      const [dx, dy] = offsetOf(side, wide);
      const rect = {
        x: at[0] + dx - wide / 2 - 4,
        y: at[1] + dy - NAME_HEIGHT / 2,
        width: wide + 8,
        height: NAME_HEIGHT,
      };
      if (rect.x < 0 || rect.y < 0) continue;
      if (rect.x + rect.width > width || rect.y + rect.height > height) continue;
      if (rects.some((r) => touch(r, rect))) continue;
      const hides = pictures.reduce((sum, picture) => sum + shared(picture, rect), 0);
      if (!best || hides < best.hides) best = { side, rect, hides };
      if (!hides || (moving && last !== null)) break;
    }
    if (!best) continue;
    rects.push(best.rect);
    placed.push(names[i]!);
    sides[i] = best.side;
    left -= 1;
  }
  return sides;
}

const touch = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** More marks than one for this many square pixels hide what they mark. */
const ROOM_FOR_MARK = 70_000;

export interface MarkToPlace {
  /** Where on the window it belongs. */
  readonly at: Point;
  readonly state: "open" | "current" | "done";
}

/**
 * Chooses the marks that are there: the first of the list among those in sight, and as many as
 * leave the map readable. The others appear when somebody comes closer.
 */
export function chooseMarks(
  marks: readonly MarkToPlace[],
  panels: readonly Rect[],
  { width, height }: Size,
): number[] {
  const all = [{ x: 0, y: 0, width, height }];
  const isIn = (rects: readonly Rect[], [x, y]: Point) =>
    rects.some((r) => x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height);
  const turn = { current: 0, open: 1, done: 2 };
  return marks
    .map(({ at, state }, i) => ({ i, at, turn: turn[state] }))
    .filter(({ at }) => isIn(all, at) && !isIn(panels, at))
    .sort((a, b) => a.turn - b.turn || a.i - b.i)
    .slice(0, Math.max(8, Math.round((width * height) / ROOM_FOR_MARK)))
    .map(({ i }) => i);
}

/** Pushes places apart until each has `room` pixels to the next. The same input gives the same output. */
export function pushApart(places: readonly Point[], room: number): Point[] {
  const at = places.map(([x, y]): [number, number] => [x, y]);
  for (let round = 0; round < 60; round++) {
    let moved = false;
    for (let i = 0; i < at.length; i++) {
      for (let j = 0; j < i; j++) {
        const [a, b] = [at[i]!, at[j]!];
        let [dx, dy] = [a[0] - b[0], a[1] - b[1]];
        let distance = Math.hypot(dx, dy);
        if (distance >= room - 0.01) continue;
        if (distance < 0.01) {
          // At the same spot there is no direction, so everybody gets one of their own.
          [dx, dy, distance] = [Math.cos(i * 2.4), Math.sin(i * 2.4), 1];
          a[0] += dx;
          a[1] += dy;
          moved = true;
          continue;
        }
        const push = (room - distance) / distance / 2;
        a[0] += dx * push;
        a[1] += dy * push;
        b[0] -= dx * push;
        b[1] -= dy * push;
        moved = true;
      }
    }
    if (!moved) break;
  }
  return at;
}

/** One of the things that are all of the same size, such as the pictures of points. */
export interface Thing {
  readonly n: number;
  /** Where it belongs. */
  readonly at: Point;
  /** Gets its place before the others. */
  readonly first: boolean;
}

/** How far from its place a thing may end up, compared with its own size. */
const TOO_FAR = 2.6;
const ROUNDS = 24;
/** Pushed a little further apart than they have to be, they are done sooner. */
const APART = 1.03;
/** With every round, everything goes back by this share of the way to where it belongs. */
const BACK = 0.04;

/**
 * Finds a place for every thing, so that none covers another and each stays near where it belongs.
 * They push each other apart, and those that would have to go too far are left out. The answer
 * depends on nothing but what is given, in whatever order: the same things get the same places.
 *
 * @param within Where their middles may be.
 */
export function spreadOut(
  things: readonly Thing[],
  width: number,
  height: number,
  within: Box = { x0: -Infinity, y0: -Infinity, x1: Infinity, y1: Infinity },
): Map<number, Point> {
  const order = things
    .map((thing) => ({ ...thing, turn: scattered(thing.n) }))
    .sort((a, b) => Number(b.first) - Number(a.first) || a.turn - b.turn);
  // With their size as 1 each way, two that do not touch are 1 apart in one of the two directions.
  const homes = order.map(({ at }): Point => [at[0] / width, at[1] / height]);
  const reach = TOO_FAR * Math.sqrt(width * height);
  const bounds: Box = {
    x0: within.x0 / width,
    y0: within.y0 / height,
    x1: within.x1 / width,
    y1: within.y1 / height,
  };
  const isNear = (home: Point, x: number, y: number) =>
    Math.hypot((x - home[0]) * width, (y - home[1]) * height) <= reach;
  const all = order.map((_, i) => i);
  let places = settle(homes, all, [], bounds, isNear);
  if (places.size < all.length) {
    // Without those that have no place, the others need not go as far, and that may make room.
    const there = all.filter((i) => places.has(i));
    const late = all.filter((i) => !places.has(i));
    places = settle(homes, there, late, bounds, isNear);
  }
  return new Map([...places].map(([i, [x, y]]) => [order[i]!.n, [x * width, y * height] as const]));
}

/**
 * Pushes things of size 1 apart, and gives each the next free place from where it ended up.
 *
 * @param late Those that push nobody, and take the places that are left.
 */
function settle(
  homes: readonly Point[],
  there: readonly number[],
  late: readonly number[],
  { x0, y0, x1, y1 }: Box,
  isNear: (home: Point, x: number, y: number) => boolean,
): Map<number, Point> {
  const count = there.length;
  // Those that get a place are written over the first of these again, which are done by then.
  const x = new Float64Array(count + late.length);
  const y = new Float64Array(count + late.length);
  for (const [at, i] of there.entries()) [x[at], y[at]] = homes[i]!;
  // Things are looked up by the cell of size 1 that they are in, as lists that begin in `heads`.
  const mask = 2 ** Math.ceil(Math.log2(2 * x.length + 1)) - 1;
  const heads = new Int32Array(mask + 1);
  const next = new Int32Array(x.length);
  const slot = (column: number, row: number) =>
    (Math.imul(column, 73856093) ^ Math.imul(row, 19349663)) & mask;
  for (let round = 0; round < ROUNDS; round++) {
    heads.fill(-1);
    let touching = false;
    for (let i = 0; i < count; i++) {
      const column = Math.floor(x[i]!);
      const row = Math.floor(y[i]!);
      // Those before this one are in the lists already, so that every pair is looked at once.
      for (let cell = 0; cell < 9; cell++) {
        let j = heads[slot(column + (cell % 3) - 1, row + Math.floor(cell / 3) - 1)]!;
        for (; j >= 0; j = next[j]!) {
          const across = x[i]! - x[j]!;
          const down = y[i]! - y[j]!;
          const far = Math.max(Math.abs(across), Math.abs(down));
          if (far >= APART - 0.005) continue;
          touching = true;
          if (far < 0.01) {
            // At the same spot there is no direction, so everybody gets one of their own.
            x[i]! += Math.cos(i * 2.4) / 4;
            y[i]! += Math.sin(i * 2.4) / 4;
            continue;
          }
          const push = (APART - far) / far / 2;
          x[i]! += across * push;
          y[i]! += down * push;
          x[j]! -= across * push;
          y[j]! -= down * push;
        }
      }
      const cell = slot(Math.floor(x[i]!), Math.floor(y[i]!));
      next[i] = heads[cell]!;
      heads[cell] = i;
    }
    if (!touching) break;
    const back = round < ROUNDS * 0.7 ? BACK : 0;
    for (let i = 0; i < count; i++) {
      const home = homes[there[i]!]!;
      x[i] = Math.max(x0, Math.min(x1, x[i]! + (home[0] - x[i]!) * back));
      y[i] = Math.max(y0, Math.min(y1, y[i]! + (home[1] - y[i]!) * back));
    }
  }
  // From here on the lists have those that have their place for good.
  heads.fill(-1);
  const isFree = (atX: number, atY: number) => {
    if (atX < x0 || atX > x1 || atY < y0 || atY > y1) return false;
    const column = Math.floor(atX);
    const row = Math.floor(atY);
    // What is in the way is most often right there, so the middle one of the nine cells is first.
    for (let turn = 0; turn < 9; turn++) {
      const cell = (turn + 4) % 9;
      let j = heads[slot(column + (cell % 3) - 1, row + Math.floor(cell / 3) - 1)]!;
      for (; j >= 0; j = next[j]!) {
        if (Math.abs(x[j]! - atX) < 1 && Math.abs(y[j]! - atY) < 1) return false;
      }
    }
    return true;
  };
  const places = new Map<number, Point>();
  const put = (i: number, atX: number, atY: number) => {
    for (const [dx, dy] of AROUND) {
      if (!isNear(homes[i]!, atX + dx, atY + dy) || !isFree(atX + dx, atY + dy)) continue;
      const at = places.size;
      x[at] = atX + dx;
      y[at] = atY + dy;
      const cell = slot(Math.floor(x[at]!), Math.floor(y[at]!));
      next[at] = heads[cell]!;
      heads[cell] = at;
      places.set(i, [x[at]!, y[at]!]);
      return;
    }
  };
  for (const [at, i] of there.entries()) put(i, x[at]!, y[at]!);
  for (const i of late) put(i, ...homes[i]!);
  return places;
}

/** Where to look for a free place, the closest first. */
const AROUND: readonly Point[] = [
  [0, 0],
  ...[0.05, 0.12, 0.25, 0.45, 0.7, 1, 1.4, 1.8, 2.4, 3.2, 4].flatMap((far) =>
    Array.from({ length: 16 }, (_, i): Point => {
      const turn = (i / 16) * 2 * Math.PI;
      return [far * Math.cos(turn), far * Math.sin(turn)];
    }),
  ),
];

/** A number that looks random and is always the same for the same point. */
export const scattered = (n: number): number => Math.imul(n + 1, 0x9e3779b1) >>> 0;
