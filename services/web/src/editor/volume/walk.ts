/**
 * Follows a thing from one slice to the next. Three things say where it is there: which gray
 * values it had where somebody drew it and which were around it, where it was one slice before,
 * and the edges in the picture, which its outline snaps to.
 *
 * On scans that experts outlined by hand this did much better than the model behind smart select,
 * which looks at each slice as if it were a photo.
 */
import { type Area, depthOf, piecesIn } from "./between";
import type { Slice } from "./copy";

const FINE = 1.3; // millimeters that a pixel is worked with at least
const MOST = 192; // pixels along the longer side of what is looked at
const PAD = 14; // pixels around the last outline in which the next one is looked for
const REACH = 8; // pixels that an outline can grow from one slice to the next
const RING = 12; // pixels around a thing that show what is not it
const BINS = 128;
const STEPS = 60;
const LEAST = 12; // pixels, below which it is over
const UNLIKE = 0.45; // of how well the values fit where somebody drew it
const JUMP = 0.5; // of the area that has to be shared with the slice before

/** Filled parts of columns, as in cut.ts: column, first row and end row, one after another. */
export type Columns = Int32Array<ArrayBuffer>;

interface Grid {
  width: number;
  height: number;
  /** How many pixels of the slice one of these is, in both directions. */
  by: number;
}

/** A mask in a grid of its own size. */
class Sheet {
  readonly data: Uint8Array;
  constructor(readonly grid: Grid) {
    this.data = new Uint8Array(grid.width * grid.height);
  }

  static from(columns: Columns, grid: Grid): Sheet {
    const { width, height, by } = grid;
    const sums = new Uint16Array(width * height);
    for (let i = 0; i < columns.length; i += 3) {
      const x = Math.floor(columns[i]! / by);
      if (x >= width) continue;
      for (let y = columns[i + 1]!; y < columns[i + 2]!; y++) {
        const row = Math.floor(y / by);
        if (row < height) sums[row * width + x]! += 1;
      }
    }
    const sheet = new Sheet(grid);
    const half = (by * by) / 2;
    for (let i = 0; i < sums.length; i++) sheet.data[i] = sums[i]! >= half ? 1 : 0;
    return sheet;
  }

  /** Where it is, with room at each side. Null when it is empty. */
  around(room: number): Area | null {
    const { width, height } = this.grid;
    let [x0, y0, x1, y1] = [width, height, -1, -1];
    for (let y = 0, i = 0; y < height; y++)
      for (let x = 0; x < width; x++, i++) {
        if (!this.data[i]) continue;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    if (x1 < 0) return null;
    x0 = Math.max(0, x0 - room);
    y0 = Math.max(0, y0 - room);
    return {
      x0,
      y0,
      width: Math.min(width, x1 + 1 + room) - x0,
      height: Math.min(height, y1 + 1 + room) - y0,
    };
  }
}

/** A part of a sheet or of a slice, row after row. */
function part<T extends Uint8Array | Float32Array>(whole: T, across: number, area: Area): T {
  const { x0, y0, width, height } = area;
  const out = new (whole.constructor as new (n: number) => T)(width * height);
  for (let y = 0; y < height; y++) {
    const from = (y0 + y) * across + x0;
    out.set(whole.subarray(from, from + width), y * width);
  }
  return out;
}

/** A slice in the grid: the mean of the pixels in each cell, a little smoothed against noise. */
function valuesOf(slice: Slice, across: number, { width, height, by }: Grid): Float32Array {
  const out = new Float32Array(width * height);
  const share = 1 / (by * by);
  for (let y = 0, i = 0; y < height; y++)
    for (let x = 0; x < width; x++, i++) {
      let sum = 0;
      for (let dy = 0; dy < by; dy++) {
        const row = (y * by + dy) * across + x * by;
        for (let dx = 0; dx < by; dx++) sum += slice[row + dx]!;
      }
      out[i] = sum * share;
    }
  return smoothed(out, width, height);
}

const SOFT = [0.218, 0.564, 0.218]; // a normal curve of 0.7 pixels
function smoothed(values: Float32Array, width: number, height: number): Float32Array {
  const [a, b] = [SOFT[0]!, SOFT[1]!];
  const between = new Float32Array(values.length);
  for (let y = 0; y < height; y++)
    for (let x = 0, i = y * width; x < width; x++, i++)
      between[i] =
        a * (values[x ? i - 1 : i]! + values[x < width - 1 ? i + 1 : i]!) + b * values[i]!;
  const out = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++)
    out[i] =
      a *
        (between[i >= width ? i - width : i]! +
          between[i + width < values.length ? i + width : i]!) +
      b * between[i]!;
  return out;
}

/** How much likelier each gray value is inside of a thing than around it. */
class Looks {
  private readonly table = new Float32Array(BINS);
  private readonly low: number;
  private readonly wide: number;
  readonly spread: number;

  constructor(values: Float32Array, depth: Float32Array) {
    const core: number[] = [];
    const rim: number[] = [];
    const around: number[] = [];
    for (let i = 0; i < values.length; i++) {
      const d = depth[i]!;
      if (d > 1) core.push(values[i]!);
      else if (d > 0) rim.push(values[i]!);
      else if (d < -1 && d > -RING) around.push(values[i]!);
    }
    // The rim holds pixels that are half something else.
    const inside = core.length > 100 ? core : core.concat(rim);
    inside.sort((a, b) => a - b);
    const mean = inside.reduce((s, v) => s + v, 0) / inside.length;
    const variance = inside.reduce((s, v) => s + (v - mean) ** 2, 0) / inside.length;
    const [first, last] = [
      inside[Math.floor(inside.length * 0.01)]!,
      inside[Math.floor((inside.length - 1) * 0.99)]!,
    ];
    this.spread = Math.max(Math.sqrt(variance), (last - first) / 100, 1e-3);
    this.low = first - 6 * this.spread;
    this.wide = last + 6 * this.spread - this.low;
    const count = (from: number[]) => {
      const bins = new Float32Array(BINS);
      for (const v of from) bins[this.bin(v)]! += 1;
      return blurred(bins).map((n) => n / Math.max(1, from.length) + 1e-4);
    };
    const [p, q] = [count(inside), count(around)];
    for (let i = 0; i < BINS; i++)
      this.table[i] = Math.max(-3, Math.min(3, Math.log(p[i]! / q[i]!)));
  }

  private bin(value: number): number {
    const at = Math.floor(((value - this.low) / this.wide) * BINS);
    return at < 0 ? 0 : at >= BINS ? BINS - 1 : at;
  }

  of(value: number): number {
    return this.table[this.bin(value)]!;
  }
}

function blurred(bins: Float32Array): Float32Array {
  const sd = 2.5;
  return bins.map((_, i) => {
    let [sum, all] = [0, 0];
    for (let d = -10; d <= 10; d++) {
      const share = Math.exp(-(d * d) / (2 * sd * sd));
      all += share;
      sum += share * bins[Math.max(0, Math.min(BINS - 1, i + d))]!;
    }
    return sum / all;
  });
}

/**
 * Spreads what each pixel seems to be to its neighbors, as long as there is no edge in between.
 * This is the "random walker" with a prior, solved step by step.
 */
function relaxed(
  values: Float32Array,
  hints: Float32Array,
  spread: number,
  width: number,
  height: number,
): Float32Array {
  const size = width * height;
  const [right, down] = [new Float32Array(size), new Float32Array(size)];
  const bond = (a: number, b: number) =>
    6 * (Math.exp(-(((values[a]! - values[b]!) / (1.5 * spread)) ** 2)) + 0.01);
  for (let i = 0; i < size; i++) {
    if ((i + 1) % width) right[i] = bond(i, i + 1);
    if (i + width < size) down[i] = bond(i, i + width);
  }
  const known = hints.map((h) => Math.tanh(h / 2));
  const u = known.slice();
  for (let step = 0; step < STEPS; step++)
    for (let color = 0; color < 2; color++)
      for (let y = 0; y < height; y++)
        for (let x = (y + color) % 2, i = y * width + x; x < width; x += 2, i += 2) {
          let sum = known[i]!;
          let all = 1;
          if (x + 1 < width) {
            const w = right[i]!;
            sum += w * u[i + 1]!;
            all += w;
          }
          if (x) {
            const w = right[i - 1]!;
            sum += w * u[i - 1]!;
            all += w;
          }
          if (y + 1 < height) {
            const w = down[i]!;
            sum += w * u[i + width]!;
            all += w;
          }
          if (y) {
            const w = down[i - width]!;
            sum += w * u[i - width]!;
            all += w;
          }
          u[i]! += 1.7 * (sum / all - u[i]!);
        }
  return u;
}

/** Without thin threads to things that only touch it. */
export function opened(filled: Uint8Array, width: number, height: number): Uint8Array {
  const move = (from: Uint8Array, wanted: 0 | 1) => {
    const out = from.slice();
    for (let y = 0, i = 0; y < height; y++)
      for (let x = 0; x < width; x++, i++) {
        if (from[i] === wanted) continue;
        if (
          (x ? from[i - 1] : 0) === wanted ||
          (x < width - 1 ? from[i + 1] : 0) === wanted ||
          (y ? from[i - width] : 0) === wanted ||
          (y < height - 1 ? from[i + width] : 0) === wanted
        )
          out[i] = wanted;
      }
    return out;
  };
  const count = (from: Uint8Array) => from.reduce((n, v) => n + v, 0);
  const done = move(move(move(move(filled, 0), 0), 1), 1);
  return count(done) > 0.5 * count(filled) ? done : filled;
}

/** Fills holes, and drops parts that are tiny or were nowhere in the slice before. */
export function tidied(
  filled: Uint8Array,
  before: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const size = width * height;
  const part = new Int32Array(size);
  const sizes: number[] = [0];
  const keeps: boolean[] = [false];
  const todo: number[] = [];
  let all = 0;
  for (let start = 0; start < size; start++) {
    if (part[start]) continue;
    const value = filled[start]!;
    const name = sizes.length;
    let count = 0;
    let touches = false;
    part[start] = name;
    todo.push(start);
    while (todo.length) {
      const i = todo.pop()!;
      count += 1;
      const x = i % width;
      const isEdge = !x || x === width - 1 || i < width || i >= size - width;
      touches ||= value ? before[i] === 1 : isEdge;
      const go = (n: number) => {
        if (!part[n] && filled[n] === value) {
          part[n] = name;
          todo.push(n);
        }
      };
      if (x) go(i - 1);
      if (x < width - 1) go(i + 1);
      if (i >= width) go(i - width);
      if (i < size - width) go(i + width);
    }
    sizes.push(count);
    // What is empty and does not reach the edge is a hole.
    keeps.push(value ? touches : !touches);
    if (value) all += count;
  }
  return Uint8Array.from(filled, (value, i) => {
    const name = part[i]!;
    return keeps[name] && (!value || sizes[name]! >= 0.08 * all) ? 1 : 0;
  });
}

/** From a slice that somebody drew on, slice by slice in one direction. */
export class Walk {
  private readonly grid: Grid;
  private readonly looks: Looks;
  private readonly usual: number;
  private last: Sheet;

  /**
   * @param across How wide a slice is, in pixels.
   * @param spacing Millimeters between its pixels.
   */
  constructor(
    slice: Slice,
    drawn: Columns,
    private readonly across: number,
    height: number,
    spacing: number,
  ) {
    let by = Math.max(1, Math.round(FINE / spacing));
    const gridOf = () => ({
      width: Math.floor(across / by),
      height: Math.floor(height / by),
      by,
    });
    let long = 0;
    for (let i = 0, [low, high] = [Infinity, 0]; i < drawn.length; i += 3) {
      low = Math.min(low, drawn[i + 1]!);
      high = Math.max(high, drawn[i + 2]!);
      long = Math.max(high - low, drawn[i]! - drawn[0]!);
    }
    // Something tiny is worked with as finely as it is there, something huge more coarsely.
    if (long / by < 24) by = 1;
    by = Math.max(by, Math.ceil(long / (MOST - 2 * PAD)));
    this.grid = gridOf();
    this.last = Sheet.from(drawn, this.grid);
    const area = this.last.around(RING + 2);
    if (!area) throw new Error("Nothing is drawn here.");
    const values = part(valuesOf(slice, across, this.grid), this.grid.width, area);
    const filled = part(this.last.data, this.grid.width, area);
    this.looks = new Looks(values, depthOf(filled, area.width, area.height));
    let [sum, count] = [0, 0];
    filled.forEach((is, i) => {
      if (!is) return;
      sum += this.looks.of(values[i]!);
      count += 1;
    });
    this.usual = sum / count;
  }

  /**
   * The same thing in the next slice. Null when it ends before.
   *
   * @param goesOn Somebody drew it further on, so it does not end here.
   */
  next(slice: Slice, goesOn: boolean): Columns | null {
    const { grid, looks } = this;
    const area = this.last.around(PAD);
    if (!area) return null;
    const { width, height } = area;
    const values = part(valuesOf(slice, this.across, grid), grid.width, area);
    const before = part(this.last.data, grid.width, area);
    const depth = depthOf(before, width, height);
    const hints = values.map(
      (v, i) => 0.5 * looks.of(v) + Math.max(-3, Math.min(3, depth[i]! / 2)),
    );
    const field = relaxed(values, hints, looks.spread, width, height);
    const found = Uint8Array.from(field, (u, i) => (u > 0 && depth[i]! > -REACH ? 1 : 0));
    const filled = tidied(opened(found, width, height), before, width, height);
    let [count, shared, old, fits] = [0, 0, 0, 0];
    for (let i = 0; i < filled.length; i++) {
      old += before[i]!;
      if (!filled[i]) continue;
      count += 1;
      shared += before[i]!;
      fits += looks.of(values[i]!);
    }
    const isOver =
      count < (goesOn ? 1 : LEAST) ||
      (!goesOn && (fits / count < UNLIKE * this.usual || (2 * shared) / (count + old) < JUMP));
    if (isOver) return null;
    const sheet = new Sheet(grid);
    for (let y = 0; y < height; y++)
      sheet.data.set(
        filled.subarray(y * width, (y + 1) * width),
        (area.y0 + y) * grid.width + area.x0,
      );
    this.last = sheet;
    // Pixels near the edge get a value in between, for an outline as smooth as the slice is.
    const soft = field.map((u, i) =>
      filled[i] ? Math.max(u, 0.02) : Math.min(u, depth[i]! > -REACH ? -0.02 : -1),
    );
    return enlarged(soft, area, grid.by, this.across, Math.floor(slice.length / this.across));
  }
}

/** The columns in which a field is above zero, in pixels of the slice. */
function enlarged(
  field: Float32Array,
  { x0, y0, width, height }: Area,
  by: number,
  across: number,
  rows: number,
): Columns {
  const area = {
    x0: x0 * by,
    y0: y0 * by,
    width: Math.min(across - x0 * by, width * by),
    height: Math.min(rows - y0 * by, height * by),
  };
  const read = (x: number, y: number) =>
    field[Math.max(0, Math.min(height - 1, y)) * width + Math.max(0, Math.min(width - 1, x))]!;
  const inside = (i: number) => {
    const [px, py] = [i % area.width, Math.floor(i / area.width)];
    if (by === 1) return read(px, py) > 0;
    const [x, y] = [(px + 0.5) / by - 0.5, (py + 0.5) / by - 0.5];
    const [bx, ty] = [Math.floor(x), Math.floor(y)];
    const [fx, fy] = [x - bx, y - ty];
    return (
      (read(bx, ty) * (1 - fx) + read(bx + 1, ty) * fx) * (1 - fy) +
        (read(bx, ty + 1) * (1 - fx) + read(bx + 1, ty + 1) * fx) * fy >
      0
    );
  };
  return Int32Array.from([...piecesIn(inside, area)].flat());
}

/** What lies between two answers for the same slice, one from each side. */
export function mixed(
  a: Columns,
  b: Columns,
  share: number,
  width: number,
  height: number,
): Columns {
  let [x0, y0, x1, y1] = [width, height, 0, 0];
  for (const columns of [a, b])
    for (let i = 0; i < columns.length; i += 3) {
      x0 = Math.min(x0, columns[i]!);
      x1 = Math.max(x1, columns[i]! + 1);
      y0 = Math.min(y0, columns[i + 1]!);
      y1 = Math.max(y1, columns[i + 2]!);
    }
  const area = {
    x0: Math.max(0, x0 - 1),
    y0: Math.max(0, y0 - 1),
    width: Math.min(width, x1 + 1) - Math.max(0, x0 - 1),
    height: Math.min(height, y1 + 1) - Math.max(0, y0 - 1),
  };
  const depths = [a, b].map((columns) => {
    const filled = new Uint8Array(area.width * area.height);
    for (let i = 0; i < columns.length; i += 3)
      for (let y = columns[i + 1]!; y < columns[i + 2]!; y++)
        filled[(y - area.y0) * area.width + columns[i]! - area.x0] = 1;
    // Far away it does not matter how far, or one of them would decide alone.
    return depthOf(filled, area.width, area.height).map((d) => Math.max(-10, Math.min(10, d)));
  });
  const [p, q] = depths as [Float32Array, Float32Array];
  return Int32Array.from(
    [...piecesIn((i) => p[i]! * (1 - share) + q[i]! * share > 0, area)].flat(),
  );
}
