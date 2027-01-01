/** The line of one channel: where it is at every pixel, and drawing it. */
import type { Range } from "../audio/segments";
import { type Block, type Clock, type Copy, REDUCED } from "./copy";
import type { View } from "./plot";

/** What of a clock is on screen: the finest level that is needed and there. */
export interface Visible {
  level: number;
  blocks: Block[];
  from: number;
  to: number;
  /** Samples in a pixel of the screen. */
  dense: number;
  /** Some of it is still being made. */
  isPart?: boolean;
}

const DOTS = 7; // pixels between samples from where each one gets a dot

/** Finds what to draw, and asks for finer parts when a coarser one has to do until they are here. */
export function visible(
  copy: Copy,
  clock: Clock,
  view: View,
  width: number,
  ratio: number,
  /** Whether it waits for what is made in the background, and asks for nothing. */
  isPatient = false,
): Visible | null {
  const until = view.from + width / view.scale;
  const pixels = width * ratio;
  let dense: number;
  if (clock.step !== null) dense = 1 / (view.scale * ratio * clock.step);
  else {
    const [a, b] = copy.range(clock, 0, view.from, until);
    dense = (b - a) / pixels;
  }
  const wanted = levelFor(clock, dense);
  for (let level = wanted; level <= clock.coarsest; level++) {
    const [a, b] = copy.range(clock, level, view.from, until);
    // One more at each side, for the lines that leave the screen.
    const [from, to] = [Math.max(0, a - 1), Math.min(clock.levels[level]!.count, b + 1)];
    const blocks = copy.there(clock, level, from, to);
    if (blocks) {
      const isPart = level === wanted && !copy.isWhole(clock, level, from, to);
      if (isPart && !isPatient) copy.load(clock, level, from, to).catch(() => {});
      return blocks.length ? { level, blocks, from, to, dense, isPart } : null;
    }
    if (level === wanted && !isPatient) copy.load(clock, level, from, to).catch(() => {});
  }
  return null;
}

/** The level whose buckets are about as wide as a pixel. */
const levelFor = (clock: Clock, dense: number): number =>
  Math.min(clock.coarsest, Math.floor(Math.log(Math.max(1, dense)) / Math.log(REDUCED) + 1e-6));

/** Whether something is as fine as the screen can show, and not in the place of a finer part. */
export const isFine = (clock: Clock, { level, dense, isPart }: Visible): boolean =>
  !isPart && level <= levelFor(clock, dense);

/** Gets what comes next in both directions, so that moving along finds it there. */
export function ahead(copy: Copy, clock: Clock, { level, from, to }: Visible): void {
  const more = to - from;
  const [a, b] = [Math.max(0, from - more), Math.min(clock.levels[level]!.count, to + more)];
  if (!copy.there(clock, level, a, b) || !copy.isWhole(clock, level, a, b))
    copy.load(clock, level, a, b).catch(() => {});
}

export class Trace {
  /** The lowest and highest value in each pixel, without the offset of the channel. */
  private low = new Float32Array(0);
  private high = new Float32Array(0);
  /** Places of samples, when they lie further apart than pixels. NaN interrupts the line. */
  private xs = new Float32Array(0);
  private ys = new Float32Array(0);
  private count = 0;
  /** Whether there are few enough samples for a line through them. Else it is a band. */
  isLine = false;
  private ratio = 1;

  /** Reads what is on screen, and says between which values it lies. */
  read(
    clock: Clock,
    member: number,
    seen: Visible,
    view: View,
    width: number,
    ratio: number,
  ): Range {
    this.ratio = ratio;
    this.isLine = seen.level === 0 && seen.dense < 1.5;
    return this.isLine
      ? this.readSamples(clock, member, seen, view)
      : this.readColumns(clock, member, seen, view, Math.ceil(width * ratio));
  }

  private readSamples(clock: Clock, member: number, seen: Visible, view: View): Range {
    const room = (seen.to - seen.from) * 2 + 2;
    if (this.xs.length < room) {
      this.xs = new Float32Array(room * 2);
      this.ys = new Float32Array(room * 2);
    }
    let [n, low, high, before] = [0, Infinity, -Infinity, -Infinity];
    for (const { first, count, times, values } of seen.blocks) {
      const some = values[member]!;
      const end = Math.min(count, seen.to - first);
      for (let i = Math.max(0, seen.from - first); i < end; i++) {
        const ms = times ? times[i]! : (first + i) * clock.step!;
        if (clock.gap !== null && ms - before > clock.gap && n) this.ys[n++] = Number.NaN;
        before = ms;
        const value = some[i]!;
        this.xs[n] = (ms - view.from) * view.scale;
        this.ys[n++] = value;
        if (value < low) low = value;
        if (value > high) high = value;
      }
    }
    this.count = n;
    return { start: low, end: high };
  }

  private readColumns(
    clock: Clock,
    member: number,
    seen: Visible,
    view: View,
    columns: number,
  ): Range {
    if (this.low.length !== columns) {
      this.low = new Float32Array(columns);
      this.high = new Float32Array(columns);
    }
    const { low, high } = this;
    low.fill(Infinity);
    high.fill(-Infinity);
    const { level, blocks } = seen;
    const size = REDUCED ** level;
    const scale = view.scale * this.ratio;
    let [least, most] = [Infinity, -Infinity];
    let [before, last] = [-Infinity, -1];
    for (const { first, count, times, values } of blocks) {
      const some = values[member]!;
      const end = Math.min(count, seen.to - first);
      for (let i = Math.max(0, seen.from - first); i < end; i++) {
        const lowest = level ? some[2 * i]! : some[i]!;
        if (Number.isNaN(lowest)) continue; // missing
        const highest = level ? some[2 * i + 1]! : lowest;
        let [from, to] = [0, 0];
        if (times) {
          from = times[level ? 2 * i : i]!;
          to = times[level ? 2 * i + 1 : i]!;
        } else {
          from = (first + i) * size * clock.step!;
          to = from + (size - 1) * clock.step!;
        }
        const start = Math.floor((from - view.from) * scale);
        const stop = Math.min(columns - 1, Math.floor((to - view.from) * scale));
        // Without a pause between them, both sides of an empty pixel belong together.
        if (times && last >= 0 && start > last + 1 && from - before <= (clock.gap ?? 0))
          for (let c = last + 1; c < Math.min(start, columns); c++) {
            low[c] = Math.min(lowest, low[last]!);
            high[c] = Math.max(highest, high[last]!);
          }
        for (let c = Math.max(0, start); c <= stop; c++) {
          if (lowest < low[c]!) low[c] = lowest;
          if (highest > high[c]!) high[c] = highest;
        }
        if (stop >= 0) last = stop;
        before = to;
        if (stop >= 0 && start < columns) {
          if (lowest < least) least = lowest;
          if (highest > most) most = highest;
        }
      }
    }
    return { start: least, end: most };
  }

  /** Draws it into a box. `low` and `high` are the values at the lower and upper edge. */
  draw(
    ctx: CanvasRenderingContext2D,
    { low, high }: { low: number; high: number },
    top: number,
    height: number,
    thick: number,
  ): void {
    const by = height / (high - low);
    const y = (value: number) =>
      Math.max(top - 1, Math.min(top + height + 1, top + (high - value) * by));
    if (this.isLine) this.drawLine(ctx, y, thick);
    else this.drawColumns(ctx, y, thick);
  }

  private drawLine(ctx: CanvasRenderingContext2D, y: (value: number) => number, thick: number) {
    const { xs, ys, count } = this;
    ctx.lineWidth = thick;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    let isOn = false;
    let alone = true;
    const lone: number[] = [];
    for (let i = 0; i < count; i++) {
      const value = ys[i]!;
      if (Number.isNaN(value)) {
        if (isOn && alone) lone.push(i - 1);
        isOn = false;
        continue;
      }
      if (isOn) ctx.lineTo(xs[i]!, y(value));
      else ctx.moveTo(xs[i]!, y(value));
      alone = !isOn;
      isOn = true;
    }
    if (isOn && alone) lone.push(count - 1);
    ctx.stroke();
    const isWide = count > 1 && (xs[count - 1]! - xs[0]!) / count > DOTS;
    const dot = (i: number) => {
      ctx.beginPath();
      ctx.arc(xs[i]!, y(ys[i]!), thick * 1.5, 0, 2 * Math.PI);
      ctx.fill();
    };
    for (let i = 0; isWide && i < count; i++) if (!Number.isNaN(ys[i]!)) dot(i);
    if (!isWide) for (const i of lone) dot(i);
  }

  /** One shape around all pixels that follow each other, a line thick where the signal rests. */
  private drawColumns(ctx: CanvasRenderingContext2D, y: (value: number) => number, thick: number) {
    const { low, high, ratio } = this;
    const half = thick / 2;
    const columns = low.length;
    ctx.beginPath();
    for (let c = 0; c < columns; c++) {
      if (low[c]! > high[c]!) continue;
      const first = c;
      while (c + 1 < columns && low[c + 1]! <= high[c + 1]!) c++;
      // Neighbors that do not touch are drawn up to each other, half of the way each.
      const upper = (i: number) => {
        let v = high[i]!;
        if (i > first && low[i - 1]! > v) v = (v + low[i - 1]!) / 2;
        if (i < c && low[i + 1]! > high[i]!) v = Math.max(v, (high[i]! + low[i + 1]!) / 2);
        return y(v) - half;
      };
      const lower = (i: number) => {
        let v = low[i]!;
        if (i > first && high[i - 1]! < v) v = (v + high[i - 1]!) / 2;
        if (i < c && high[i + 1]! < low[i]!) v = Math.min(v, (low[i]! + high[i + 1]!) / 2);
        return y(v) + half;
      };
      ctx.moveTo(first / ratio, upper(first));
      for (let i = first; i <= c; i++) ctx.lineTo((i + 0.5) / ratio, upper(i));
      ctx.lineTo((c + 1) / ratio, upper(c));
      ctx.lineTo((c + 1) / ratio, lower(c));
      for (let i = c; i >= first; i--) ctx.lineTo((i + 0.5) / ratio, lower(i));
      ctx.lineTo(first / ratio, lower(first));
      ctx.closePath();
    }
    ctx.fill();
  }
}
