/**
 * What is done to the samples of a channel before people see it: taking other channels away,
 * filters without delay, and what is computed from the result. It works on a window of samples
 * that is somewhat longer than what is asked for, see marginOf. Samples that are missing are NaN.
 *
 * The filters are those of scipy.signal: butter(2, ...) and iirnotch(..., Q=30), applied by
 * sosfiltfilt, which goes over the signal forwards and then backwards. So a wave stays where it is,
 * and at the limit of a filter a quarter of its power is left.
 */
import { REDUCED } from "./copy";

const SHARP = 30; // how narrow the notch is: 50 Hz with a width of 1.7 Hz
const SETTLED = 1e-5; // what is left of the beginning of a window where its result is used
const SECONDS = 4; // of signal behind each column of a spectrum
const ROWS = 128; // of a spectrogram at most
export const PAIRS = 4; // levels that are made of each piece

export interface Filters {
  /** Hz. */
  high: number | null;
  low: number | null;
  notch: number | null;
}
export type Shows = "line" | "change" | "power" | "spectrogram";

/** One step of a filter of second order. */
interface Section {
  b: [number, number, number];
  a: [number, number];
}

/** The steps of these filters at a sampling rate. What is beyond half of it takes nothing away. */
export function sectionsOf({ high, low, notch }: Filters, rate: number): Section[] {
  const sections: Section[] = [];
  const limit = (at: number, isHigh: boolean): Section => {
    const k = Math.tan((Math.PI * at) / rate);
    const norm = 1 / (1 + Math.SQRT2 * k + k * k);
    const gain = (isHigh ? 1 : k * k) * norm;
    return {
      b: [gain, (isHigh ? -2 : 2) * gain, gain],
      a: [2 * (k * k - 1) * norm, (1 - Math.SQRT2 * k + k * k) * norm],
    };
  };
  const fits = (at: number | null): at is number => at !== null && at > 0 && at < rate / 2;
  if (fits(high)) sections.push(limit(high, true));
  if (fits(low)) sections.push(limit(low, false));
  if (fits(notch)) {
    const at = (2 * Math.PI * notch) / rate;
    const gain = 1 / (1 + Math.tan(at / SHARP / 2));
    const turn = -2 * gain * Math.cos(at);
    sections.push({ b: [gain, turn, gain], a: [turn, 2 * gain - 1] });
  }
  return sections;
}

/** After how many samples a filter no longer knows where it began. */
function memoryOf(sections: readonly Section[]): number {
  let slowest = 0;
  for (const { a } of sections) {
    const under = (a[0] * a[0]) / 4 - a[1];
    const size = under < 0 ? Math.sqrt(a[1]) : Math.abs(a[0]) / 2 + Math.sqrt(under);
    slowest = Math.max(slowest, size);
  }
  return slowest ? Math.ceil(Math.log(SETTLED) / Math.log(Math.min(slowest, 1 - 1e-9))) : 0;
}

/** Samples of a window of a spectrum, and from one to the next. */
export const windowOf = (rate: number): { size: number; hop: number } => {
  const size = 2 ** Math.max(6, Math.min(12, Math.round(Math.log2(SECONDS * rate))));
  return { size, hop: size / 2 };
};

/** How many samples are needed at each side of what is asked for. */
export function marginOf(filters: Filters, shows: Shows, rate: number): number {
  const spectrum = shows === "power" || shows === "spectrogram" ? windowOf(rate).size / 2 : 0;
  return memoryOf(sectionsOf(filters, rate)) + spectrum + (shows === "change" ? 1 : 0);
}

/** Runs the sections over a stretch in place, as if it had always been at its first value. */
function run(x: Float64Array, sections: readonly Section[]): void {
  let level = x[0]!;
  for (const { b, a } of sections) {
    const [b0, b1, b2] = b;
    const [a1, a2] = a;
    const after = ((b0 + b1 + b2) / (1 + a1 + a2)) * level;
    let z1 = after - b0 * level;
    let z2 = b2 * level - a2 * after;
    for (let i = 0; i < x.length; i++) {
      const value = x[i]!;
      const y = b0 * value + z1;
      z1 = b1 * value - a1 * y + z2;
      z2 = b2 * value - a2 * y;
      x[i] = y;
    }
    level = after;
  }
}

/** Filters a stretch without gaps forwards and backwards, in place. */
function both(x: Float64Array, sections: readonly Section[]): void {
  const more = Math.min(3 * (2 * sections.length + 1), x.length - 1);
  const long = new Float64Array(x.length + 2 * more);
  long.set(x, more);
  const [first, last] = [x[0]!, x.at(-1)!];
  for (let i = 0; i < more; i++) {
    long[i] = 2 * first - x[more - i]!;
    long[more + x.length + i] = 2 * last - x[x.length - 2 - i]!;
  }
  run(long, sections);
  long.reverse();
  run(long, sections);
  long.reverse();
  x.set(long.subarray(more, more + x.length));
}

/** Filters each stretch between samples that are missing, in place. */
export function filtered(x: Float64Array, filters: Filters, rate: number): void {
  const sections = sectionsOf(filters, rate);
  if (!sections.length) return;
  let from = 0;
  for (let i = 0; i <= x.length; i++) {
    if (i < x.length && !Number.isNaN(x[i]!)) continue;
    if (i > from) both(x.subarray(from, i), sections);
    from = i + 1;
  }
}

/** The lowest and highest value of every few samples, or of every few such pairs. */
export function reduced(values: Float32Array, arePairs: boolean): Float32Array {
  const each = arePairs ? 2 : 1;
  const count = values.length / each;
  const found = new Float32Array(2 * Math.ceil(count / REDUCED));
  for (let i = 0; i < found.length; i += 2) {
    let [low, high] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    const end = Math.min(count, (i / 2 + 1) * REDUCED) * each;
    for (let k = (i / 2) * REDUCED * each; k < end; k += each) {
      if (values[k]! < low) low = values[k]!;
      if (values[k + each - 1]! > high) high = values[k + each - 1]!;
    }
    [found[i], found[i + 1]] = low > high ? [Number.NaN, Number.NaN] : [low, high];
  }
  return found;
}

// --- What is computed ----------------------------------------------------------------------------

/** How fast a signal changes, in a second. */
function change(x: Float64Array, rate: number): Float64Array {
  const found = new Float64Array(x.length).fill(Number.NaN);
  for (let i = 0; i < x.length; i++) {
    const before = Number.isNaN(x[i - 1] ?? Number.NaN) ? i : i - 1;
    const after = Number.isNaN(x[i + 1] ?? Number.NaN) ? i : i + 1;
    if (after > before) found[i] = ((x[after]! - x[before]!) * rate) / (after - before);
  }
  return found;
}

/** The transform of a real signal as long as a power of two: what it replaces, real and imaginary. */
function transform(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) [re[i], re[j]] = [re[j]!, re[i]!];
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2;
    for (let k = 0; k < half; k++) {
      const angle = (-2 * Math.PI * k) / size;
      const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
      for (let i = k; i < n; i += size) {
        const j = i + half;
        const [a, b] = [re[j]! * cos - im[j]! * sin, re[j]! * sin + im[j]! * cos];
        [re[j], im[j]] = [re[i]! - a, im[i]! - b];
        re[i] = re[i]! + a;
        im[i] = im[i]! + b;
      }
    }
  }
}

/** Which frequencies a spectrum has between two: the first step, and how many, each so wide. */
export function stepsOf(band: readonly [number, number], rate: number) {
  const width = rate / windowOf(rate).size;
  const first = Math.max(1, Math.ceil(band[0] / width - 1e-9));
  const last = Math.min(windowOf(rate).size / 2, Math.floor(band[1] / width + 1e-9));
  return { width, first, count: Math.max(0, last - first + 1) };
}

/** Rows of a spectrogram, from the lowest frequency. */
export const rowsOf = (band: readonly [number, number], rate: number): number =>
  Math.max(1, Math.min(ROWS, stepsOf(band, rate).count));

/**
 * The strength of the frequencies in a band over time, in the square of the unit of the signal: all
 * of it in each column, or in decibels for each row of a picture, one column after the other.
 */
function spectrum(
  x: Float64Array,
  rate: number,
  band: readonly [number, number],
  from: number,
  columns: number,
  isPicture: boolean,
): Float32Array {
  const { size, hop } = windowOf(rate);
  const { width, first, count } = stepsOf(band, rate);
  const rows = isPicture ? rowsOf(band, rate) : 1;
  const found = new Float32Array(columns * rows).fill(Number.NaN);
  const shape = Float64Array.from({ length: size }, (_, i) => Math.sin((Math.PI * i) / size) ** 2);
  const weight = 2 / (rate * shape.reduce((sum, w) => sum + w * w, 0));
  const [re, im] = [new Float64Array(size), new Float64Array(size)];
  for (let c = 0; c < columns; c++) {
    const start = from + c * hop - size / 2;
    let sum = 0;
    for (let i = 0; i < size; i++) sum += x[start + i] ?? Number.NaN;
    if (Number.isNaN(sum)) continue; // something is missing, or the recording is over
    im.fill(0);
    for (let i = 0; i < size; i++) re[i] = (x[start + i]! - sum / size) * shape[i]!;
    transform(re, im);
    const strength = (k: number) => (re[k]! ** 2 + im[k]! ** 2) * weight;
    for (let r = 0; r < rows; r++) {
      const a = first + Math.floor((r * count) / rows);
      const b = Math.max(a + 1, first + Math.floor(((r + 1) * count) / rows));
      let all = 0;
      for (let k = a; k < b; k++) all += strength(k);
      found[c * rows + r] = isPicture ? 10 * Math.log10(all / (b - a) + 1e-20) : all * width;
    }
  }
  return found;
}

// --- One piece of work ---------------------------------------------------------------------------

export interface Task {
  id: number;
  rate: number;
  /** What is added up: each source with its weight. All begin at the same sample. */
  sources: { values: Float32Array; weight: number }[];
  filters: Filters;
  shows: Shows;
  band: [number, number];
  /** Where in the sources the result begins, and for how many samples. */
  from: number;
  count: number;
}
export interface Done {
  id: number;
  /** Samples, or columns of a spectrum. */
  values: Float32Array;
  /** The lowest and highest of every 8, 64, 512 and 4,096 samples. Spectra have none. */
  pairs: Float32Array[];
  /** Between which values most of it lies, the lowest and the highest. */
  typical: [number, number];
  ends: [number, number];
}

/** Does all that a lane asks for with a piece of a recording. */
export function compute(task: Task): Done {
  const { id, rate, sources, filters, shows, band, from, count } = task;
  let x: Float64Array = new Float64Array(sources[0]!.values.length);
  for (const { values, weight } of sources)
    for (let i = 0; i < x.length; i++) x[i] = x[i]! + values[i]! * weight;
  filtered(x, filters, rate);
  if (shows === "power" || shows === "spectrogram") {
    const columns = Math.ceil(count / windowOf(rate).hop);
    const values = spectrum(x, rate, band, from, columns, shows === "spectrogram");
    return { id, values, pairs: [], ...spread(values) };
  }
  if (shows === "change") x = change(x, rate);
  const values = Float32Array.from(x.subarray(from, from + count));
  const pairs: Float32Array[] = [];
  for (let one: Float32Array = values; pairs.length < PAIRS; pairs.push(one))
    one = reduced(one, pairs.length > 0);
  return { id, values, pairs, ...spread(values) };
}

function spread(values: Float32Array): Pick<Done, "typical" | "ends"> {
  const each = Math.max(1, Math.floor(values.length / 20_000));
  const some = values.filter((v, i) => i % each === 0 && !Number.isNaN(v)).sort();
  if (!some.length) return { typical: [Number.NaN, Number.NaN], ends: [Number.NaN, Number.NaN] };
  const at = (share: number) => some[Math.round(share * (some.length - 1))]!;
  return { typical: [at(0.005), at(0.995)], ends: [some[0]!, some.at(-1)!] };
}
