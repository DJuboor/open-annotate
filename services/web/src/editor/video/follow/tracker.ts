/**
 * Follows objects from frame to frame with UETrack, a small network that looks at a square around
 * where the object was and says where it is now. Takes pixels and gives boxes; it knows nothing of
 * the page, of videos, or of how the network is run.
 */

/** x, y, width and height in pixels of the picture. */
export type Box = readonly [x: number, y: number, w: number, h: number];

/** All pixels of a frame: red, green, blue and something that is not looked at, row by row. */
export interface Picture {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

/** Runs the two parts of the network, for several objects at once. */
export interface Network {
  /** What to look for, from how the object looks where somebody drew it. */
  template(pixels: Float32Array, covered: Float32Array, objects: number): Promise<Float32Array>;
  /** How likely the object is at each of 14 x 14 places, and its box there. */
  search(
    pixels: Float32Array,
    lookFor: Float32Array,
    objects: number,
  ): Promise<{ score: Float32Array; boxes: Float32Array }>;
}

export interface Seen {
  /** null while it is covered or gone. */
  box: Box | null;
  /** From 0 to 1. It drops in the moment in which the object goes, and rises again on another one. */
  sure: number;
  /** When it is back: where it was in the frames before, in which that was not sure yet. */
  earlier?: Box[] | undefined;
}

/** Less sure than this: the object is gone, and is looked for where it was seen last. */
export const LOST = 0.4;
/**
 * As sure as this, or as it usually was with this object if that is less, and for so many frames in
 * the same place: it is back.
 */
export const BACK = { sure: 0.6, frames: 3 } as const;

interface Followed {
  lookFor: Float32Array;
  /** Where it is, or was seen last. */
  box: Box;
  /** While it is gone: where something like it was found in the last frames. Otherwise null. */
  found: Box[] | null;
  /** Somebody said that it is gone, and it was not lost from sight since then. */
  isHidden: boolean;
  /** How sure it usually is with this object. */
  usual: number | null;
}

const SEARCH = 224; // pixels of the square that is searched
const TEMPLATE = 112; // pixels of the square that shows the object
const CELLS = SEARCH / 16;
const LOOK_FOR = 49 * 384; // numbers that describe an object
const SMALLEST = 10; // pixels that a box has at least
const MEAN = [0.485 * 255, 0.456 * 255, 0.406 * 255] as const;
const SPREAD = [0.229 * 255, 0.224 * 255, 0.225 * 255] as const;

/** Movement to the edge of the square is unlikely, so places there count less. */
const HILL = Float32Array.from({ length: CELLS * CELLS }, (_, i) => {
  const rise = (at: number) => 0.5 * (1 - Math.cos((2 * Math.PI * (at + 1)) / (CELLS + 1)));
  return rise(i % CELLS) * rise(Math.floor(i / CELLS));
});

/**
 * Writes a square of the picture as the network wants it: one color after the other, around zero.
 * Between pixels it takes the average of the four around, and outside of the picture it is black.
 */
export function square(
  { data, width, height }: Picture,
  left: number,
  top: number,
  side: number,
  out: number,
  into: Float32Array,
  at = 0,
): void {
  const step = side / out;
  const area = out * out;
  /** For each place: the pixel before it, the one after it, and how near that one is. */
  const places = (start: number, size: number) =>
    Array.from({ length: out }, (_, i) => {
      const place = Math.min(side - 1, Math.max(0, (i + 0.5) * step - 0.5));
      const before = Math.floor(place);
      const inside = (p: number) => (p >= 0 && p < size ? p : -1);
      const after = Math.min(side - 1, before + 1);
      return [inside(start + before), inside(start + after), place - before] as const;
    });
  const columns = places(left, width);
  const rows = places(top, height);
  for (let y = 0; y < out; y++) {
    const [above, below, down] = rows[y]!;
    for (let x = 0; x < out; x++) {
      const [before, after, right] = columns[x]!;
      for (let color = 0; color < 3; color++) {
        const pixel = (row: number, column: number) =>
          row < 0 || column < 0 ? 0 : data[(row * width + column) * 4 + color]!;
        const upper = pixel(above, before) * (1 - right) + pixel(above, after) * right;
        const lower = pixel(below, before) * (1 - right) + pixel(below, after) * right;
        into[at + color * area + y * out + x] =
          (upper * (1 - down) + lower * down - MEAN[color]!) / SPREAD[color]!;
      }
    }
  }
}

/** The corner and the side of a square around a box that is so many times as large. */
function around([x, y, w, h]: Box, times: number) {
  const side = Math.max(1, Math.ceil(Math.sqrt(w * h) * times));
  return {
    left: Math.round(x + w / 2 - side / 2),
    top: Math.round(y + h / 2 - side / 2),
    side,
  };
}

/** How much of each of the 7 x 7 parts of its square the object fills. */
export function coverOf([, , w, h]: Box, side: number): Float32Array {
  const filled = (length: number) => {
    const half = (length * TEMPLATE) / side / 2;
    const [from, to] = [55.5 - half, 55.5 + half].map((v) => (v / 111) * TEMPLATE);
    return Array.from({ length: 7 }, (_, part) => {
      let count = 0;
      for (let i = part * 16; i < part * 16 + 16; i++) if (i >= from! && i < to!) count += 1;
      return count / 16;
    });
  };
  const [across, down] = [filled(w), filled(h)];
  return Float32Array.from({ length: 49 }, (_, i) => down[Math.floor(i / 7)]! * across[i % 7]!);
}

function keptInside(x: number, y: number, w: number, h: number, { width, height }: Picture): Box {
  const clamp = (v: number, low: number, high: number) => Math.min(Math.max(low, v), high);
  const [left, top] = [clamp(x, 0, width - SMALLEST), clamp(y, 0, height - SMALLEST)];
  const [right, bottom] = [clamp(x + w, SMALLEST, width), clamp(y + h, SMALLEST, height)];
  return [left, top, Math.max(SMALLEST, right - left), Math.max(SMALLEST, bottom - top)];
}

function overlap(a: Box, b: Box): number {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  return w <= 0 || h <= 0 ? 0 : (w * h) / (a[2] * a[3] + b[2] * b[3] - w * h);
}

export class Tracker {
  private readonly known = new Map<number, Followed>();

  constructor(private readonly network: Network) {}

  /**
   * Follows an object.
   *
   * @param drawn Where somebody drew it in this picture, to know what it looks like.
   * @param from Where it is now, when it was followed further than that already.
   * @param isHidden Somebody said that it is gone. What is found right there is something else, so
   *   it has to be lost from sight before it can come back.
   */
  async start(id: number, picture: Picture, drawn: Box, from = drawn, isHidden = false) {
    const { left, top, side } = around(drawn, 2);
    const pixels = new Float32Array(3 * TEMPLATE * TEMPLATE);
    square(picture, left, top, side, TEMPLATE, pixels);
    const lookFor = await this.network.template(pixels, coverOf(drawn, side), 1);
    const found = isHidden ? [] : null;
    this.known.set(id, { lookFor: lookFor.slice(), box: from, found, isHidden, usual: null });
  }

  stop(id: number): void {
    this.known.delete(id);
  }

  /** Where these objects are in the next frame, or in the one before. */
  async step(picture: Picture, ids: readonly number[]): Promise<Map<number, Seen>> {
    const objects = ids.map((id) => this.known.get(id)!);
    const found = new Map<number, Seen>();
    if (!objects.length) return found;
    const size = 3 * SEARCH * SEARCH;
    const pixels = new Float32Array(objects.length * size);
    const lookFor = new Float32Array(objects.length * LOOK_FOR);
    const squares = objects.map((object, i) => {
      const where = around(object.box, 4);
      square(picture, where.left, where.top, where.side, SEARCH, pixels, i * size);
      lookFor.set(object.lookFor, i * LOOK_FOR);
      return where;
    });
    const { score, boxes } = await this.network.search(pixels, lookFor, objects.length);
    for (const [i, object] of objects.entries()) {
      const first = i * HILL.length;
      let best = 0;
      for (let at = 1; at < HILL.length; at++)
        if (score[first + at]! * HILL[at]! > score[first + best]! * HILL[best]!) best = at;
      const { side } = squares[i]!;
      const [cx, cy, w, h] = [0, 1, 2, 3].map((n) => boxes[(first + best) * 4 + n]! * side);
      const [x, y] = [object.box[0] + object.box[2] / 2, object.box[1] + object.box[3] / 2];
      const [left, top] = [x - side / 2 + cx! - w! / 2, y - side / 2 + cy! - h! / 2];
      const sure = score[first + best]!;
      const earlier = object.found ?? undefined;
      const isSeen = this.decide(object, keptInside(left, top, w!, h!, picture), sure);
      found.set(ids[i]!, isSeen ? { box: object.box, sure, earlier } : { box: null, sure });
    }
    return found;
  }

  /** Whether what was found is the object. Only then it is looked for there in the next frame. */
  private decide(object: Followed, box: Box, sure: number): boolean {
    if (!object.found) {
      if (sure < LOST) object.found = [];
    } else if (object.isHidden) {
      object.isHidden = sure >= LOST;
    } else {
      const last = object.found.at(-1);
      const isSame =
        sure >= Math.min(BACK.sure, object.usual ?? 1) && (!last || overlap(last, box) > 0.3);
      object.found = isSame ? [...object.found, box] : [];
      if (object.found.length >= BACK.frames) object.found = null;
    }
    if (object.found) return false;
    object.box = box;
    object.usual = object.usual === null ? sure : 0.9 * object.usual + 0.1 * sure;
    return true;
  }
}

const [ACROSS, DOWN] = [32, 18];
/** Two frames of one scene differ by 16 at most, and frames before and after a cut by 42 or more. */
const CUT = 30;

/** A frame in very few pixels, to compare it with the next one. */
export function glance({ data, width, height }: Picture): Float32Array {
  const small = new Float32Array(ACROSS * DOWN * 3);
  const count = 4; // pixels that are looked at for each of them, in both directions
  for (let i = 0; i < ACROSS * DOWN * count * count; i++) {
    const across = i % (ACROSS * count);
    const down = Math.floor(i / (ACROSS * count));
    const x = Math.floor(((across + 0.5) / (ACROSS * count)) * width);
    const y = Math.floor(((down + 0.5) / (DOWN * count)) * height);
    const to = (Math.floor(down / count) * ACROSS + Math.floor(across / count)) * 3;
    for (let color = 0; color < 3; color++)
      small[to + color]! += data[(y * width + x) * 4 + color]! / count ** 2;
  }
  return small;
}

/** Whether another scene begins between two frames. Nothing can be followed across that. */
export function isCut(before: Float32Array, after: Float32Array): boolean {
  return before.reduce((sum, v, i) => sum + Math.abs(v - after[i]!), 0) / before.length > CUT;
}
