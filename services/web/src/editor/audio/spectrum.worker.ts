/** Turns pieces of sound into columns of a spectrogram. */
import { Axis, type Scale } from "./look";

export interface Job {
  id: number;
  /** Pieces of the same size, each a column or, with several per column, the loudest counts. */
  pieces: Float32Array<ArrayBuffer>;
  size: number;
  perColumn: number;
  rows: number;
  rate: number;
  scale: Scale;
  low: number;
  high: number;
}
export interface Done {
  id: number;
  /** How loud, in the steps of LEVEL, row by row from the top, which is the highest frequency. */
  levels: Uint8Array<ArrayBuffer>;
  /** What only few of the levels are above, and what half of them are above. 0 in silence. */
  loud: number;
  quiet: number;
}

const QUIETEST = -130; // decibels below a tone at full volume, which is level 0
export const LEVEL = -QUIETEST / 255; // decibels from one level to the next
const LARGEST = 32_768;
const SMALLEST = 1024; // shorter pieces are filled up, so that frequencies blend into each other
const FEW = 0.003;

/** The length of the transform, a power of two that the piece fits into. */
const lengthFor = (size: number): number =>
  Math.min(LARGEST, Math.max(SMALLEST, 2 ** Math.ceil(Math.log2(size))));

/** Pieces longer than this cannot be measured at once. */
export const LONGEST_PIECE = LARGEST;

interface Tables {
  cos: Float32Array;
  sin: Float32Array;
  reversed: Uint16Array;
}
const known = new Map<number, Tables>();
function tablesOf(length: number): Tables {
  let found = known.get(length);
  if (!found) {
    const half = length / 2;
    const angle = (2 * Math.PI) / length;
    found = {
      cos: Float32Array.from({ length: half }, (_, i) => Math.cos(angle * i)),
      sin: Float32Array.from({ length: half }, (_, i) => Math.sin(angle * i)),
      reversed: Uint16Array.from({ length }, (_, i) => {
        let r = 0;
        for (let bit = 1; bit < length; bit <<= 1) r = (r << 1) | (i & bit ? 1 : 0);
        return r;
      }),
    };
    known.set(length, found);
  }
  return found;
}

function transform(re: Float32Array, im: Float32Array, { cos, sin }: Tables): void {
  const length = re.length;
  for (let half = 1; half < length; half <<= 1) {
    const step = length / (2 * half);
    for (let start = 0; start < length; start += 2 * half) {
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = a + half;
        const c = cos[k * step]!;
        const s = sin[k * step]!;
        const r = re[b]! * c + im[b]! * s;
        const i = im[b]! * c - re[b]! * s;
        re[b] = re[a]! - r;
        im[b] = im[a]! - i;
        re[a]! += r;
        im[a]! += i;
      }
    }
  }
}

export function spectrum(job: Job): Done {
  const { pieces, size, perColumn, rows, rate } = job;
  const axis = new Axis(job.scale, job.low, job.high, rate / 2);
  const count = pieces.length / size;
  const columns = count / perColumn;
  const levels = new Uint8Array(rows * columns);
  const length = lengthFor(size);
  const tables = tablesOf(length);
  const window = Float32Array.from(
    { length: size },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size),
  );
  const re = new Float32Array(length);
  const im = new Float32Array(length);
  const half = length / 2;
  const power = new Float32Array(half + 1);
  const bins = Float32Array.from({ length: rows + 1 }, (_, row) =>
    Math.min(half - 1, (axis.frequencyAt(1 - row / rows) / rate) * length),
  );
  // A tone at full volume has this power in its bin, and two pieces are measured at once.
  const full = (size / 4) ** 2 * 4;
  const quietest = 10 ** (QUIETEST / 10);
  const seen = new Uint32Array(256);
  for (let column = 0; column < columns; column++) {
    power.fill(0);
    for (let p = 0; p < perColumn; p += 2) {
      // One piece as the real and the next as the imaginary part: both for the price of one.
      const first = (column * perColumn + p) * size;
      const second = p + 1 < perColumn ? first + size : -1;
      re.fill(0);
      im.fill(0);
      for (let i = 0; i < size; i++) {
        const at = tables.reversed[i]!;
        re[at] = pieces[first + i]! * window[i]!;
        if (second >= 0) im[at] = pieces[second + i]! * window[i]!;
      }
      transform(re, im, tables);
      for (let k = 0; k <= half; k++) {
        const other = (length - k) % length;
        const a = (re[k]! + re[other]!) ** 2 + (im[k]! - im[other]!) ** 2;
        const b = second < 0 ? 0 : (im[k]! + im[other]!) ** 2 + (re[k]! - re[other]!) ** 2;
        power[k] = Math.max(power[k]!, a, b);
      }
    }
    for (let row = 0; row < rows; row++) {
      const high = bins[row]!;
      const low = bins[row + 1]!;
      let value = 0;
      if (high - low < 1) {
        const k = Math.floor((high + low) / 2);
        const share = (high + low) / 2 - k;
        value = power[k]! * (1 - share) + power[k + 1]! * share;
      } else for (let k = Math.floor(low); k <= high; k++) value = Math.max(value, power[k]!);
      const decibels = 10 * Math.log10(value / full + quietest);
      const level = Math.max(0, Math.min(255, Math.round((decibels - QUIETEST) / LEVEL)));
      levels[row * columns + column] = level;
      seen[level]!++;
    }
  }
  let loud = 255;
  for (let above = seen[255]!; loud > 0 && above < FEW * levels.length; ) above += seen[--loud]!;
  let quiet = 0;
  for (let below = seen[0]!; below < levels.length / 2; ) below += seen[++quiet]!;
  return { id: job.id, levels, loud, quiet };
}

if (typeof window === "undefined") {
  self.onmessage = ({ data }: MessageEvent<Job>) => {
    const done = spectrum(data);
    self.postMessage(done, { transfer: [done.levels.buffer] });
  };
}
