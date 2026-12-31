/**
 * Finds the places in a recording that look like one that somebody marked. At every place the shape
 * is compared after taking out how high it lies and how strong it is, which is the z-normalized
 * distance that matrix profiles use, computed with the Fourier transform. Being much weaker or
 * stronger costs a little, because flat noise can have any shape.
 */

/** In samples. A moment has no length, so the one with which its likes stand out most is taken. */
const WIDTHS = [48, 72, 96, 144, 216];
const WIDER = 0.01; // what twice the width must win, because a wide one sees the neighbors as well
const SHORTEST = 16; // samples: with fewer, everything looks alike
const LEAST = 0.3; // nothing below is offered
const [EMPTY_FROM, EMPTY_TO] = [0.45, 0.8];
const MISSING = 0.1; // of the samples of a place at most

export interface Search {
  /** Samples of each channel, all taken at the same times. NaN where one is missing. */
  channels: Float32Array[];
  /** What was marked, in samples. The same twice for a moment. */
  from: number;
  to: number;
}
export interface Matches {
  /** The first sample of each place, or the sample of each moment, the most similar first. */
  at: Int32Array;
  /** From 0.3 to 1. */
  scores: Float32Array;
  /** How many of them are likely right: those above the widest gap between good and bad ones. */
  likely: number;
}

class Fourier {
  private readonly cos: Float64Array;
  private readonly sin: Float64Array;
  private readonly swaps: Uint32Array;

  constructor(readonly size: number) {
    this.cos = Float64Array.from({ length: size / 2 }, (_, i) =>
      Math.cos((2 * Math.PI * i) / size),
    );
    this.sin = Float64Array.from({ length: size / 2 }, (_, i) =>
      Math.sin((2 * Math.PI * i) / size),
    );
    const bits = Math.log2(size);
    this.swaps = new Uint32Array(size);
    for (let i = 1; i < size; i++)
      this.swaps[i] = (this.swaps[i >> 1]! >> 1) | ((i & 1) << (bits - 1));
  }

  /** In place, and without dividing by the size. */
  run(re: Float64Array, im: Float64Array, inverse = false): void {
    const { size, cos, sin, swaps } = this;
    for (let i = 0; i < size; i++) {
      const k = swaps[i]!;
      if (k <= i) continue;
      const [a, b] = [re[i]!, im[i]!];
      re[i] = re[k]!;
      im[i] = im[k]!;
      re[k] = a;
      im[k] = b;
    }
    const sign = inverse ? 1 : -1;
    for (let half = 1; half < size; half *= 2) {
      const step = size / (2 * half);
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step]!;
        const wi = sign * sin[k * step]!;
        for (let i = k; i < size; i += 2 * half) {
          const j = i + half;
          const xr = re[j]! * wr - im[j]! * wi;
          const xi = re[j]! * wi + im[j]! * wr;
          re[j] = re[i]! - xr;
          im[j] = im[i]! - xi;
          re[i] = re[i]! + xr;
          im[i] = im[i]! + xi;
        }
      }
    }
  }
}

/**
 * Adds to `sum` how much every place of a signal looks like a part of it, times the weight that is
 * returned. The weight is near 1 for a shape and near 0 for noise, in which a sample says nothing
 * about the next one. So a channel on which nothing happened does not hide what others show.
 */
function compare(x: Float32Array, from: number, width: number, sum: Float32Array): number {
  let mean = 0;
  for (let i = 0; i < width; i++) mean += x[from + i]! / width;
  let [own, steps] = [0, 0];
  for (let i = 0; i < width; i++) own += (x[from + i]! - mean) ** 2;
  for (let i = 1; i < width; i++) steps += (x[from + i]! - x[from + i - 1]!) ** 2;
  const weight = Math.max(0.01, 1 - steps / (2 * own));
  own = Math.sqrt(own / width);
  if (own < 1e-9 * (1 + Math.abs(mean))) return 0; // a flat line looks like nothing
  let size = 8192;
  while (size < width * 6) size *= 2;
  const fourier = new Fourier(size);
  const [kr, ki] = [new Float64Array(size), new Float64Array(size)];
  for (let i = 0; i < width; i++) kr[i] = x[from + i]! - mean;
  fourier.run(kr, ki);
  const [re, im] = [new Float64Array(size), new Float64Array(size)];
  const hop = size - width + 1;
  const places = sum.length;
  const parts = [re, im];
  for (let at = 0; at < places; at += 2 * hop) {
    // Two stretches at once: one is the real part, and the other the imaginary part.
    parts.forEach((part, n) => {
      const start = at + n * hop;
      const end = Math.max(start, Math.min(x.length, start + size));
      part.set(x.subarray(start, end));
      part.fill(0, Math.max(0, end - start));
    });
    fourier.run(re, im);
    for (let i = 0; i < size; i++) {
      const [a, b, c, d] = [re[i]!, im[i]!, kr[i]!, -ki[i]!];
      re[i] = a * c - b * d;
      im[i] = a * d + b * c;
    }
    fourier.run(re, im, true);
    parts.forEach((part, n) => {
      const start = at + n * hop;
      const end = Math.min(places, start + hop);
      if (end <= start) return;
      // Mean and spread of every window, from sums that slide along. They start anew in each part.
      const zero = x[start]!;
      let [one, two] = [0, 0];
      for (let i = 0; i < width; i++) {
        const v = x[start + i]! - zero;
        one += v;
        two += v * v;
      }
      for (let i = start; i < end; i++) {
        const spread = Math.sqrt(Math.max(0, two / width - (one / width) ** 2));
        if (spread > 1e-6 * own) {
          const alike = part[i - start]! / (size * width * spread * own);
          const ratio = spread > own ? own / spread : spread / own;
          sum[i] = sum[i]! + weight * Math.min(1, alike) * Math.sqrt(ratio);
        }
        const [out, into] = [x[i]! - zero, (x[i + width] ?? zero) - zero];
        one += into - out;
        two += into * into - out * out;
      }
    });
  }
  return weight;
}

/** Places that look more alike than all others around them. Two never share half of their width. */
function peaksOf(scores: Float32Array, width: number): { at: Int32Array; scores: Float32Array } {
  const apart = Math.max(1, width >> 1);
  // The highest of each stretch is found first, so that only few places have to be sorted.
  const some: number[] = [];
  for (let start = 0; start < scores.length; start += apart) {
    const end = Math.min(scores.length, start + apart);
    let best = start;
    for (let i = start + 1; i < end; i++) if (scores[i]! > scores[best]!) best = i;
    if (scores[best]! < LEAST) continue;
    const isPeak =
      scores[best]! >= (scores[best - 1] ?? -1) && scores[best]! >= (scores[best + 1] ?? -1);
    if (isPeak) some.push(best);
  }
  some.sort((a, b) => scores[b]! - scores[a]!);
  const taken = new Uint8Array(scores.length);
  const found = some.filter((i) => {
    if (taken[i]) return false;
    taken.fill(1, Math.max(0, i - apart), i + apart + 1);
    return true;
  });
  return { at: Int32Array.from(found), scores: Float32Array.from(found, (i) => scores[i]!) };
}

/**
 * Where good matches end: at the score that fewest places have, because what is alike and what is
 * not lie on both sides of it. Also says how empty it is there, compared to what is above.
 */
export function cut(scores: Float32Array): { likely: number; empty: number } {
  const bins = new Float64Array(101);
  for (const s of scores) bins[Math.max(0, Math.min(100, Math.round(s * 100)))]!++;
  const around = (score: number) => {
    let sum = 0;
    for (let i = score - 7; i <= score + 7; i++)
      sum += (bins[Math.min(100, i)] ?? 0) * Math.min(1, (8 - Math.abs(i - score)) / 5);
    return sum;
  };
  const places: [number, number][] = [];
  for (let s = EMPTY_FROM * 100; s <= EMPTY_TO * 100; s++) places.push([s, around(s)]);
  const least = Math.min(...places.map(([, n]) => n));
  const emptiest = places.filter(([, n]) => n <= least + 0.5);
  const score = emptiest[emptiest.length >> 1]![0] / 100;
  const end = scores.findIndex((s) => s < score);
  const likely = end < 0 ? scores.length : end;
  return { likely, empty: least / Math.max(1, likely) };
}

/** Without holes: what is missing repeats what came before. Also counts the holes until each place. */
function filled(x: Float32Array): { x: Float32Array; holes: Uint32Array | null } {
  const first = x.findIndex((v) => !Number.isNaN(v));
  if (first < 0) return { x: new Float32Array(x.length), holes: null };
  let holes: Uint32Array | null = null;
  if (x.some((v) => Number.isNaN(v))) {
    const own = Float32Array.from(x);
    holes = new Uint32Array(x.length + 1);
    let last = x[first]!;
    for (let i = 0; i < x.length; i++) {
      const missing = Number.isNaN(x[i]!);
      holes[i + 1] = holes[i]! + Number(missing);
      if (missing) own[i] = last;
      else last = x[i]!;
    }
    return { x: own, holes };
  }
  return { x, holes };
}

export function findAlike({ channels, from, to }: Search, onProgress = (_: number) => {}): Matches {
  const signals = channels.map(filled);
  const length = signals[0]!.x.length;
  const isMoment = from === to;
  const own = to - from;
  const widths = isMoment ? WIDTHS : [Math.max(own, SHORTEST)];
  let best: (Matches & { quality: number }) | null = null;
  widths.forEach((width, n) => {
    if (width > length) return;
    const middle = isMoment ? from : from + own / 2;
    const start = Math.max(0, Math.min(length - width, Math.round(middle - width / 2)));
    const offset = from - start;
    const sum = new Float32Array(length - width + 1);
    let used = 0;
    signals.forEach(({ x, holes }, i) => {
      used += compare(x, start, width, sum);
      if (holes)
        for (let k = 0; k < sum.length; k++)
          if (holes[k + width]! - holes[k]! > MISSING * width) sum[k] = Number.NEGATIVE_INFINITY;
      onProgress((n + (i + 1) / signals.length) / widths.length);
    });
    if (!used) return;
    for (let k = 0; k < sum.length; k++) sum[k]! /= used;
    const { at, scores } = peaksOf(sum, isMoment ? width : Math.max(own, SHORTEST));
    const { likely, empty } = cut(scores);
    // With only itself above the gap, this width says nothing about the others.
    const quality = (likely > 1 ? -empty : -1) - WIDER * Math.log2(width / widths[0]!);
    if (best && quality <= best.quality) return;
    best = { at: at.map((i) => i + offset), scores, likely, quality };
  });
  return best ?? { at: new Int32Array(), scores: new Float32Array(), likely: 0 };
}
